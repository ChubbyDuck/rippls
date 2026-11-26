import * as NodeServices from '@effect/platform-node/NodeServices';
import { type Config, Effect, FileSystem, Path } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/unstable/process';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

import {
  checkConfig,
  classifierConfig,
  commitConfig,
  engineConfig,
  engineConfigProvider,
  isClassified,
  strategiesConfig,
  viaOf,
  workspaceConfig,
} from '~/Core/Shared/Domain/EngineConfig';
import { fallbackHitl } from '~/Core/Tickets/Domain/Entities/Ticket/properties/Hitl';
import { RepositoryRootNotFound } from '~/Core/Tickets/Domain/Exceptions/RepositoryRootNotFound';

import { init, initReport, type InitOutcome } from './init';
import { loadEngineFileConfig } from './load';
import { commentedDefaults, defaultFileConfig, scaffoldedConfig } from './scaffold';

// `rippls init`, against a temporary Git repository.

type Services = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

const run = <A, E>(effect: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

const git = (cwd: string, args: readonly string[]) =>
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) => spawner.string(ChildProcess.make('git', args, { cwd })))
  );

// A temporary folder by its real path, with the folders given below it.
const folderWith = (...folders: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.realPath(yield* fs.makeTempDirectory({ prefix: 'rippls-init-' }));
    yield* Effect.forEach(folders, (folder) => fs.makeDirectory(path.join(base, folder), { recursive: true }));
    return base;
  });

// A Git repository with the folders given below its root.
const repositoryWith = (...folders: readonly string[]) =>
  folderWith(...folders).pipe(Effect.tap((root) => git(root, ['init'])));

// A PATH with no `claude` on it, and one whose only folder holds an executable `claude`.
const noClaude = { PATH: '' };

const withClaude = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const bin = yield* folderWith();
  yield* fs.writeFileString(`${bin}/claude`, '#!/bin/sh\n');
  yield* fs.chmod(`${bin}/claude`, 0o755);
  return { PATH: bin };
});

const exists = (file: string) => FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.exists(file)));

const read = (file: string) => FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.readFileString(file)));

test('with no path, it creates the queue in the current folder and the config at the Repository Root', async () => {
  const root = await run(repositoryWith('apps/web'));

  const outcome = await run(init({ start: `${root}/apps/web`, env: noClaude }));

  expect(outcome).toEqual({
    folder: `${root}/apps/web`,
    queue: `${root}/apps/web/.agents/tickets`,
    configFile: `${root}/rippls.config.yaml`,
    createdQueue: true,
    createdConfig: true,
    claudeOnPath: false,
  });
  expect(await run(exists(`${root}/apps/web/.agents/tickets`))).toBe(true);
  expect(await run(exists(`${root}/.agents/tickets`))).toBe(false);
  expect(await run(read(`${root}/rippls.config.yaml`))).toBe(scaffoldedConfig);
});

test('with a path, it creates that folder’s queue, relative to the Repository Root, from any folder', async () => {
  const root = await run(repositoryWith('docs/guides'));

  const outcome = await run(init({ start: `${root}/docs/guides`, folder: 'apps/harness', env: noClaude }));

  expect(outcome.folder).toBe(`${root}/apps/harness`);
  expect(outcome.queue).toBe(`${root}/apps/harness/.agents/tickets`);
  expect(outcome.createdQueue).toBe(true);
  expect(await run(exists(`${root}/apps/harness/.agents/tickets`))).toBe(true);
  expect(await run(exists(`${root}/docs/guides/.agents`))).toBe(false);
});

test('an existing config and queue are left as they are, and the run reports that nothing changed', async () => {
  const root = await run(repositoryWith('.agents/tickets'));
  const config = "export default { workspace: 'worktree' };\n";
  const ticket = '# 01 — First\n';
  await run(
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) =>
        Effect.all([
          fs.writeFileString(`${root}/rippls.config.ts`, config),
          fs.writeFileString(`${root}/.agents/tickets/01-first.md`, ticket),
        ])
      )
    )
  );

  const outcome = await run(init({ start: root, env: noClaude }));

  expect(outcome).toMatchObject({ configFile: `${root}/rippls.config.ts`, createdQueue: false, createdConfig: false });
  expect(await run(read(`${root}/rippls.config.ts`))).toBe(config);
  expect(await run(read(`${root}/.agents/tickets/01-first.md`))).toBe(ticket);
  expect(await run(exists(`${root}/rippls.config.yaml`))).toBe(false);
  expect(initReport(outcome)).toContain('Nothing changed.');
});

test('a second run changes nothing and says so', async () => {
  const root = await run(repositoryWith());
  const first = await run(init({ start: root, env: noClaude }));
  await run(
    FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.writeFileString(`${root}/rippls.config.yaml`, 'workspace: worktree\n')))
  );

  const second = await run(init({ start: root, env: noClaude }));

  expect(second).toEqual({ ...first, createdQueue: false, createdConfig: false });
  expect(await run(read(`${root}/rippls.config.yaml`))).toBe('workspace: worktree\n');
  expect(initReport(first)).not.toContain('Nothing changed.');
  expect(initReport(second)).toContain('Nothing changed.');
});

test('it fails outside a Git repository, and creates nothing', async () => {
  const outside = await run(folderWith());

  const error = await run(Effect.flip(init({ start: outside, env: noClaude })));

  expect(error).toBeInstanceOf(RepositoryRootNotFound);
  expect(error.message).toContain('Git repository');
  expect(await run(exists(`${outside}/.agents`))).toBe(false);
});

test('the scaffolded config loads as no config does', async () => {
  const root = await run(repositoryWith());
  const empty = await run(folderWith());
  await run(init({ start: root, env: noClaude }));

  expect(await run(loadEngineFileConfig(root))).toEqual(await run(loadEngineFileConfig(empty)));
});

const resolve = <A>(config: Config.Config<A>, input: unknown) =>
  Effect.runSync(config.parse(engineConfigProvider(input)));

test('the scaffolded config lists every default key as a commented line, and uncommenting it changes no setting', () => {
  const uncommented: unknown = parse(commentedDefaults.replaceAll(/^# ?/gm, ''));

  expect(scaffoldedConfig).toContain(commentedDefaults);
  expect(commentedDefaults.split('\n').every((line) => line.startsWith('#'))).toBe(true);
  for (const key of Object.keys(defaultFileConfig)) {
    expect(commentedDefaults).toMatch(new RegExp(`^# ${key}:`, 'm'));
  }
  expect(uncommented).toEqual(defaultFileConfig);
  const settings: ReadonlyArray<Config.Config<unknown>> = [
    workspaceConfig,
    classifierConfig,
    checkConfig,
    commitConfig,
    strategiesConfig,
  ];
  for (const config of settings) {
    expect(resolve(config, uncommented)).toEqual(resolve(config, {}));
  }
  const { harnesses, source, ...rest } = resolve(engineConfig, uncommented);
  const { harnesses: defaultHarnesses, ...defaultRest } = resolve(engineConfig, { harnesses: [{ name: 'Claude' }] });
  expect(rest).toEqual(defaultRest);
  expect(harnesses.map(({ name, ...harness }) => ({ name, via: viaOf({ name, ...harness }) }))).toEqual(
    defaultHarnesses.map((harness) => ({ name: harness.name, via: viaOf(harness) }))
  );
  expect(source).toEqual({ _tag: 'folder', defaultHitl: fallbackHitl, classify: true });
  expect(source !== undefined && isClassified(source)).toBe(isClassified({ _tag: 'folder' }));
});

test('it finds `claude` on PATH, and warns when it is not there', async () => {
  const root = await run(repositoryWith());
  const env = await run(withClaude);

  expect((await run(init({ start: root, env }))).claudeOnPath).toBe(true);
  expect((await run(init({ start: root, env: noClaude }))).claudeOnPath).toBe(false);
});

const outcome: InitOutcome = {
  folder: '/repo/apps/web',
  queue: '/repo/apps/web/.agents/tickets',
  configFile: '/repo/rippls.config.yaml',
  createdQueue: true,
  createdConfig: true,
  claudeOnPath: true,
};

test('the report warns when `claude` is not on PATH, and prints the next steps', () => {
  const warning = (lines: ReadonlyArray<string>) => lines.filter((line) => line.startsWith('Warning:'));

  expect(warning(initReport(outcome))).toEqual([]);
  expect(warning(initReport({ ...outcome, claudeOnPath: false })).join('\n')).toContain('`claude`');
  const report = initReport(outcome).join('\n');
  expect(report).toContain('Created the Queue /repo/apps/web/.agents/tickets');
  expect(report).toContain('Created the Repository config /repo/rippls.config.yaml');
  expect(report).toContain('NN-slug.md');
  expect(report).toContain('Run `rippls` from /repo/apps/web');
});
