import { Effect, Layer } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/unstable/process';

import { RepositoryRoot } from '~/Core/Shared/Domain/RepositoryRoot';
import { RepositoryRootNotFound } from '~/Core/Tickets/Domain/Exceptions/RepositoryRootNotFound';

// The Repository Root of a folder, or of the folder where Rippls started. Outside a
// work tree, git exits with an error and prints nothing on stdout, and the output of
// a command does not carry its exit code, so no output means no Repository Root.
export const repositoryRootOf = (cwd?: string) =>
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.string(ChildProcess.make('git', ['rev-parse', '--show-toplevel'], { cwd, stderr: 'ignore' }))
    ),
    Effect.map((output) => output.trim()),
    Effect.filterOrFail((root) => root !== ''),
    Effect.mapError(() => new RepositoryRootNotFound())
  );

export const RepositoryRootLive = Layer.effect(RepositoryRoot, repositoryRootOf());
