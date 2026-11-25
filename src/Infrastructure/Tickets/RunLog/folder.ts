import { DateTime, Effect, FileSystem, Layer, Option, Path } from 'effect';

import { RunLogError } from '~/Core/Tickets/Domain/Exceptions/RunLogError';
import { RunLog } from '~/Core/Tickets/Ports/RunLog';

// Ignores everything in the folder, the ignore file included, so a Run Log never
// makes the tree dirty and never shows up in a merge.
const ignoreEverything = '# Run Logs of Rippls: Git never sees them.\n*\n';

/**
 * The file name of a Run Log: the start time of its run in UTC, to the second. The
 * colons become dashes, so every file system accepts the name.
 */
export const runLogName = (startedAt: DateTime.Utc): string =>
  `${DateTime.formatIso(startedAt).slice(0, 19).replaceAll(':', '-')}Z.md`;

/**
 * The Run Log of this run in the given `run-logs` folder, named by the time the
 * layer is built: the start of the run.
 */
export const RunLogFolderLive = (folder: string) =>
  Layer.effect(
    RunLog,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(folder, runLogName(yield* DateTime.now));
      const ignoreFile = path.join(folder, '.gitignore');
      const failed = (cause: unknown) => new RunLogError({ path: file, cause });
      return {
        path: file,
        prepare: fs.makeDirectory(folder, { recursive: true }).pipe(
          Effect.andThen(fs.exists(ignoreFile)),
          Effect.flatMap((exists) => (exists ? Effect.void : fs.writeFileString(ignoreFile, ignoreEverything))),
          Effect.mapError(failed)
        ),
        read: fs.exists(file).pipe(
          Effect.flatMap((exists) =>
            exists ? fs.readFileString(file).pipe(Effect.map(Option.some)) : Effect.succeed(Option.none<string>())
          ),
          Effect.mapError(failed)
        ),
      };
    })
  );
