import * as NodeServices from '@effect/platform-node/NodeServices';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Effect, FileSystem, Option, Path, type PlatformError } from 'effect';
import { beforeEach, expect, test, vi } from 'vitest';

import { SlashCommandNotFound } from '~/Core/Shared/Domain/Exceptions/SlashCommandNotFound';

import {
  agentEnvironmentOf,
  agentSdkHarness,
  agentSdkOptionsOf,
  claudeExecutableOf,
  completionSignalOf,
  listsCommand,
  modelOf,
  slashCommandOf,
} from './agentSdk';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

const queryMock = vi.mocked(query);

beforeEach(() => {
  queryMock.mockReset();
});

const run = { executable: '/usr/local/bin/claude', cwd: '/repo', env: {} };

test('the options run the given executable in the Workspace as the full Claude Code agent, with every setting source, in auto permission mode', () => {
  expect(agentSdkOptionsOf(run)).toEqual({
    pathToClaudeCodeExecutable: '/usr/local/bin/claude',
    cwd: '/repo',
    env: {},
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project', 'local'],
    permissionMode: 'auto',
  });
});

test('the options carry a model and an effort only when they are set', () => {
  expect(agentSdkOptionsOf({ ...run, model: 'opus', effort: 'xhigh' })).toMatchObject({ model: 'opus', effort: 'xhigh' });
  expect(agentSdkOptionsOf(run)).not.toHaveProperty('model');
  expect(agentSdkOptionsOf(run)).not.toHaveProperty('effort');
});

test('the environment of the Agent has no CLAUDECODE and no CLAUDE_CODE_ variable, and keeps every other one', () => {
  const env = {
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_SSE_PORT: '1234',
    CLAUDE_CONFIG_DIR: '/home/me/.claude',
    ANTHROPIC_API_KEY: 'key',
    DATABASE_URL: 'postgres://db',
    PATH: '/usr/bin',
  };

  const kept = {
    CLAUDE_CONFIG_DIR: '/home/me/.claude',
    ANTHROPIC_API_KEY: 'key',
    DATABASE_URL: 'postgres://db',
    PATH: '/usr/bin',
  };
  expect(agentEnvironmentOf(env)).toEqual(kept);
  expect(agentSdkOptionsOf({ ...run, env }).env).toEqual(kept);
});

test('a demanded tier maps to its alias, whatever model config sets', () => {
  expect(modelOf({ tier: 'low' }, undefined)).toBe('haiku');
  expect(modelOf({ tier: 'mid' }, undefined)).toBe('sonnet');
  expect(modelOf({ tier: 'high' }, 'claude-fable-5-2')).toBe('opus');
});

test('with no tier demanded, the run takes the configured model, or none so that the CLI runs its default', () => {
  expect(modelOf(undefined, undefined)).toBeUndefined();
  expect(modelOf({ fast: true, generation: 'previous' }, undefined)).toBeUndefined();
  expect(modelOf(undefined, 'claude-fable-5-2')).toBe('claude-fable-5-2');
  expect(modelOf({ fast: false }, 'sonnet')).toBe('sonnet');
});

// Resolves the executable against a PATH of new folders, which `prepare` may fill.
const executableIn = (
  configured: string | undefined,
  prepare: (dirs: readonly [string, string, string]) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem>
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'rippls-path-' });
        const dirs = [path.join(root, 'a'), path.join(root, 'b'), path.join(root, 'c')] as const;
        yield* Effect.forEach(dirs, (dir) => fs.makeDirectory(dir));
        yield* prepare(dirs);
        const found = yield* claudeExecutableOf(configured, { PATH: dirs.join(':') }, fs, path);
        return { found: Option.getOrUndefined(found), dirs };
      })
    ).pipe(Effect.provide(NodeServices.layer))
  );

const writeClaude = (dir: string, mode: number) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) =>
      fs.writeFileString(`${dir}/claude`, '#!/bin/sh\n').pipe(Effect.andThen(fs.chmod(`${dir}/claude`, mode)))
    )
  );

test('the executable is the first executable `claude` on PATH', async () => {
  const { found, dirs } = await executableIn(undefined, ([, second, third]) =>
    writeClaude(second, 0o644).pipe(Effect.andThen(writeClaude(third, 0o755)))
  );

  expect(found).toBe(`${dirs[2]}/claude`);
});

test('the configured executable wins over the one on PATH', async () => {
  const { found } = await executableIn('/opt/claude/bin/claude', ([first]) => writeClaude(first, 0o755));

  expect(found).toBe('/opt/claude/bin/claude');
});

test('with no `claude` on PATH and none configured, there is no executable', async () => {
  const { found } = await executableIn(undefined, () => Effect.void);

  expect(found).toBeUndefined();
});

test('a verdict is read from the final message: the signal it states last', () => {
  const signals = ['VERDICT:PASS', 'VERDICT:FAIL'];

  expect(completionSignalOf('All criteria are met.\n\nVERDICT:PASS', signals)).toBe('VERDICT:PASS');
  expect(completionSignalOf('I would print VERDICT:PASS, but a test fails.\nVERDICT:FAIL', signals)).toBe('VERDICT:FAIL');
  expect(completionSignalOf('Done.', signals)).toBeUndefined();
  expect(completionSignalOf('VERDICT:PASS', undefined)).toBeUndefined();
});

test('a prompt starts with a slash command by its name, and a path or a later slash is none', () => {
  expect(slashCommandOf('/implement .agents/tickets/38.md')).toBe('implement');
  expect(slashCommandOf('/plugin:skill')).toBe('plugin:skill');
  expect(slashCommandOf('/src/index.ts is broken')).toBeUndefined();
  expect(slashCommandOf('Implement the ticket, then run /code-review')).toBeUndefined();
  expect(slashCommandOf(' /implement')).toBeUndefined();
});

test('a session has a command by its name or by an alias', () => {
  const commands = [{ name: 'usage', description: '', argumentHint: '', aliases: ['cost'] }];

  expect(listsCommand(commands, 'usage')).toBe(true);
  expect(listsCommand(commands, 'cost')).toBe(true);
  expect(listsCommand(commands, 'implement')).toBe(false);
});

const textOf = (message: SDKUserMessage): string =>
  typeof message.message.content === 'string'
    ? message.message.content
    : message.message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

// A session that lists the given commands, and answers each prompt it is sent with
// a successful result. A session sent no prompt ends with no message. As the SDK
// does, it starts reading the prompt stream before `query` returns.
const sessionListing = (commands: readonly string[], sent: string[]) =>
  queryMock.mockImplementation(({ prompt }) => {
    if (typeof prompt === 'string') {
      throw new Error('the prompt is sent as a stream');
    }
    const prompts = prompt[Symbol.asyncIterator]();
    const first = prompts.next();
    return Object.assign(
        (async function* () {
          for (let next = await first; next.done !== true; next = await prompts.next()) {
            sent.push(textOf(next.value));
            yield { type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: 'session-1' };
          }
        })(),
        {
          supportedCommands: async () => commands.map((name) => ({ name, description: '', argumentHint: '' })),
          close: () => undefined,
        }
      ) as unknown as ReturnType<typeof query>;
  });

const runPrompt = (prompt: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'rippls-agent-sdk-' });
        return yield* agentSdkHarness({ executable: '/usr/local/bin/claude' }, root, path, fs)
          .run(prompt, { label: 'ticket-1-step-1' })
          .pipe(Effect.result);
      })
    ).pipe(Effect.provide(NodeServices.layer))
  );

test('a prompt that starts with a command the session lists is sent', async () => {
  const sent: string[] = [];
  sessionListing(['implement', 'code-review'], sent);

  const outcome = await runPrompt('/implement .agents/tickets/38.md');

  expect(sent).toEqual(['/implement .agents/tickets/38.md']);
  expect(outcome).toMatchObject({ _tag: 'Success', success: { session: 'session-1', finalMessage: 'Done.' } });
});

test('a prompt that starts with a command the session does not list is not sent, and the run fails with its name', async () => {
  const sent: string[] = [];
  sessionListing(['code-review'], sent);

  const outcome = await runPrompt('/implement .agents/tickets/38.md');

  expect(sent).toEqual([]);
  expect(outcome).toMatchObject({ _tag: 'Failure', failure: new SlashCommandNotFound({ command: 'implement' }) });
});

test('a missing slash command names the command in its message', () => {
  expect(new SlashCommandNotFound({ command: 'implement' }).message).toBe('the session has no /implement command');
});

test('a prompt that does not start with a slash command is sent', async () => {
  const sent: string[] = [];
  sessionListing([], sent);

  const outcome = await runPrompt('Implement the ticket.');

  expect(sent).toEqual(['Implement the ticket.']);
  expect(outcome).toMatchObject({ _tag: 'Success' });
});
