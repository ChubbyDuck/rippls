import { Effect, type FileSystem, type Path } from 'effect';

const logsOf = (path: Path.Path, repositoryRoot: string) => path.join(repositoryRoot, '.sandcastle', 'logs');

// The per-run log file of a Harness run, named by its label. Every Harness writes
// its full session there.
export const harnessLogOf = (path: Path.Path, repositoryRoot: string, label: string) =>
  path.join(logsOf(path, repositoryRoot), `${label}.log`);

// The logs folder keeps itself out of Git with an ignore file of its own, so that a
// log never makes the Workspace dirty: in place, the logs are inside the Repository
// Root that the clean check reads. An ignore file already there is kept. A folder
// that cannot be written is left to the run, which reports its own failure.
export const ignoreHarnessLogs = (fs: FileSystem.FileSystem, path: Path.Path, repositoryRoot: string) => {
  const logs = logsOf(path, repositoryRoot);
  const ignoreFile = path.join(logs, '.gitignore');
  return fs.exists(ignoreFile).pipe(
    Effect.flatMap((exists) =>
      exists
        ? Effect.void
        : fs.makeDirectory(logs, { recursive: true }).pipe(Effect.andThen(fs.writeFileString(ignoreFile, '*\n')))
    ),
    Effect.ignore
  );
};
