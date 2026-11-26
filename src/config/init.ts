import { Effect, FileSystem, Option, Path } from 'effect';

import { claudeExecutableOf } from '~/Infrastructure/Shared/HarnessSelector/agentSdk';
import { repositoryRootOf } from '~/Core/Tickets/Application/UseCases/RunEngine/repositoryRoot';

import { configFileIn } from './load';
import { QUEUE_FOLDER } from './queue';
import { SCAFFOLDED_CONFIG_FILE, scaffoldedConfig } from './scaffold';

export interface InitRequest {
  // The folder where Rippls started.
  readonly start: string;
  // The folder to set up, relative to the Repository Root. Without one, the start folder.
  readonly folder?: string;
  // The environment whose PATH is searched for `claude`.
  readonly env: Readonly<Record<string, string | undefined>>;
}

// What `rippls init` found and did: the queue and the config, and whether this run created each.
export interface InitOutcome {
  readonly queue: string;
  readonly config: string;
  readonly createdQueue: boolean;
  readonly createdConfig: boolean;
  readonly claudeOnPath: boolean;
}

/**
 * Sets up a folder of a Git repository for Rippls: its queue, `.agents/tickets`, and
 * the repository config at the Repository Root when the root has no config file. It
 * overwrites nothing, so a second run changes nothing. It fails outside a Git
 * repository.
 */
export const init = Effect.fn('init')(function* ({ start, folder, env }: InitRequest) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* repositoryRootOf(start);
  const queue = path.join(folder === undefined ? start : path.resolve(root, folder), QUEUE_FOLDER);
  const createdQueue = !(yield* fs.exists(queue));
  if (createdQueue) {
    yield* fs.makeDirectory(queue, { recursive: true });
  }
  const existingConfig = yield* configFileIn(root);
  const config = path.join(root, existingConfig ?? SCAFFOLDED_CONFIG_FILE);
  const createdConfig = existingConfig === undefined;
  if (createdConfig) {
    yield* fs.writeFileString(config, scaffoldedConfig, { flag: 'wx' });
  }
  const claudeOnPath = Option.isSome(yield* claudeExecutableOf(undefined, env, fs, path));
  return { queue, config, createdQueue, createdConfig, claudeOnPath } satisfies InitOutcome;
});

// The lines `rippls init` prints: what it created or left as it was, a warning when
// `claude` is not on PATH, and the next steps.
export const initReport = (outcome: InitOutcome): ReadonlyArray<string> => [
  outcome.createdQueue ? `Created the queue ${outcome.queue}` : `The queue ${outcome.queue} already exists`,
  outcome.createdConfig ? `Created the config ${outcome.config}` : `The config ${outcome.config} already exists`,
  ...(outcome.createdQueue || outcome.createdConfig ? [] : ['Nothing changed.']),
  ...(outcome.claudeOnPath
    ? []
    : [
        'Warning: no `claude` executable is on PATH. Install Claude Code, or set `executable` on the Claude Harness entry, before the first run.',
      ]),
  '',
  'Next steps:',
  `  1. Write a ticket in ${outcome.queue}, named NN-slug.md, such as 01-first-ticket.md.`,
  '  2. Run `rippls`.',
];
