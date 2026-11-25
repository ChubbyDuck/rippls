import * as NodeServices from '@effect/platform-node/NodeServices';
import { DateTime, Effect, FileSystem, Option, Path } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/unstable/process';
import { expect, test } from 'vitest';

import { RunLog } from '~/Core/Tickets/Ports/RunLog';

import { RunLogFolderLive, runLogName } from './folder';

// The folder Run Log, against a temporary Git repository whose queue is
// `.agents/tickets`, with its `run-logs` folder next to it.

const git = (cwd: string, args: readonly string[]) =>
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) => spawner.string(ChildProcess.make('git', args, { cwd }))),
    Effect.map((output) => output.trim())
  );

const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectory({ prefix: 'engine-run-log-' }));
  yield* git(root, ['init', '-b', 'trunk']);
  yield* git(root, ['config', 'user.email', 'test@test.com']);
  yield* git(root, ['config', 'user.name', 'Test']);
  yield* fs.writeFileString(path.join(root, 'base.txt'), 'from trunk\n');
  yield* git(root, ['add', '-A']);
  yield* git(root, ['commit', '-m', 'init']);
  return { root, runLogs: path.join(root, '.agents', 'run-logs') };
});

const runLogIn = (folder: string) => RunLog.pipe(Effect.provide(RunLogFolderLive(folder)));

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeServices.layer)));

test('a Run Log is named by the start time of its run in UTC, to the millisecond', () => {
  expect(runLogName(DateTime.makeUnsafe('2026-11-25T18:24:50.123Z'))).toBe('2026-11-25T18-24-50.123Z.md');
});

test('a Run Log lives in the given folder, at an absolute path', async () => {
  const { runLogs, path } = await run(
    Effect.gen(function* () {
      const { runLogs } = yield* repository;
      const runLog = yield* runLogIn(runLogs);
      return { runLogs, path: runLog.path };
    })
  );

  expect(path.startsWith(`${runLogs}/`)).toBe(true);
  expect(path).toMatch(/\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.md$/);
});

test('prepare creates the folder with an ignore file that ignores everything in it', async () => {
  const ignored = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { runLogs } = yield* repository;
      const runLog = yield* runLogIn(runLogs);
      yield* runLog.prepare;
      return yield* fs.readFileString(path.join(runLogs, '.gitignore'));
    })
  );

  expect(ignored.split('\n')).toContain('*');
});

test('a second prepare keeps the folder as it is', async () => {
  const kept = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { runLogs } = yield* repository;
      const first = yield* runLogIn(runLogs);
      yield* first.prepare;
      yield* fs.writeFileString(path.join(runLogs, '.gitignore'), '# edited by the owner\n*\n');
      yield* fs.writeFileString(first.path, '## 01-first.md\n\n- **Question:** kept?\n');
      yield* (yield* runLogIn(runLogs)).prepare;
      return {
        ignore: yield* fs.readFileString(path.join(runLogs, '.gitignore')),
        earlier: yield* fs.readFileString(first.path),
      };
    })
  );

  expect(kept).toEqual({ ignore: '# edited by the owner\n*\n', earlier: '## 01-first.md\n\n- **Question:** kept?\n' });
});

test('a Run Log written to the prepared folder leaves the tree clean', async () => {
  const status = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, runLogs } = yield* repository;
      const runLog = yield* runLogIn(runLogs);
      yield* runLog.prepare;
      yield* fs.writeFileString(runLog.path, '## 01-first.md\n\n- **Follow-up:** the status line wraps.\n');
      return yield* git(root, ['status', '--porcelain', '--untracked-files=all', '--ignored=no']);
    })
  );

  expect(status).toBe('');
});

test('read gives none when no Agent wrote the Run Log, and the file once one did', async () => {
  const reads = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { runLogs } = yield* repository;
      const runLog = yield* runLogIn(runLogs);
      yield* runLog.prepare;
      const before = yield* runLog.read;
      yield* fs.writeFileString(runLog.path, '## 01-first.md\n\n- **Question:** kept?\n');
      return { before, after: yield* runLog.read };
    })
  );

  expect(reads).toEqual({ before: Option.none(), after: Option.some('## 01-first.md\n\n- **Question:** kept?\n') });
});

test('read fails with the path of the Run Log when the file cannot be read', async () => {
  const error = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { runLogs } = yield* repository;
      const runLog = yield* runLogIn(runLogs);
      yield* runLog.prepare;
      yield* fs.makeDirectory(runLog.path);
      return yield* Effect.flip(runLog.read);
    })
  );

  expect(error._tag).toBe('RunLogError');
  expect(error.message).toContain(error.path);
});

test('prepare fails with the path of the folder when the folder cannot be made', async () => {
  const { error, runLogs } = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { runLogs } = yield* repository;
      yield* fs.makeDirectory(runLogs.replace(/\/run-logs$/, ''), { recursive: true });
      yield* fs.writeFileString(runLogs, 'a file where the folder goes\n');
      return { error: yield* Effect.flip((yield* runLogIn(runLogs)).prepare), runLogs };
    })
  );

  expect(error.path).toBe(runLogs);
  expect(error.message).toContain(`The Run Log cannot be used at ${runLogs}:`);
});
