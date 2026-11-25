import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect, FileSystem, Option, Path, type PlatformError } from 'effect';
import { expect, test } from 'vitest';

import { agentEnvironmentOf, agentSdkOptionsOf, claudeExecutableOf, completionSignalOf, modelOf } from './agentSdk';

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
