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

// What `rippls init` found and did: the folder it set up, its Queue, the file of the
// Repository config, and whether this run created each.
export interface InitOutcome {
  readonly folder: string;
  readonly queue: string;
  readonly configFile: string;
  readonly createdQueue: boolean;
  readonly createdConfig: boolean;
  readonly claudeOnPath: boolean;
}

// Init reads no config, so only the `claude` on PATH counts.
const noConfiguredExecutable = undefined;

/**
 * Sets up a folder of a Git repository for Rippls: its Queue, `.agents/tickets`, and
 * the Repository config when the Repository Root has no config file. It reads no
 * config file. It
 * overwrites nothing, so a second run changes nothing. It fails outside a Git
 * repository.
 */
export const init = Effect.fn('init')(function* ({ start, folder, env }: InitRequest) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* repositoryRootOf(start);
  const setUp = folder === undefined ? start : path.resolve(root, folder);
  const queue = path.join(setUp, QUEUE_FOLDER);
  const createdQueue = !(yield* fs.exists(queue));
  if (createdQueue) {
    yield* fs.makeDirectory(queue, { recursive: true });
  }
  const existingConfig = yield* configFileIn(root);
  const configFile = path.join(root, existingConfig ?? SCAFFOLDED_CONFIG_FILE);
  const createdConfig = existingConfig === undefined;
  if (createdConfig) {
    yield* fs.writeFileString(configFile, scaffoldedConfig, { flag: 'wx' });
  }
  const claude = yield* claudeExecutableOf(noConfiguredExecutable, env, fs, path);
  return {
    folder: setUp,
    queue,
    configFile,
    createdQueue,
    createdConfig,
    claudeOnPath: Option.isSome(claude),
  } satisfies InitOutcome;
});

// The lines `rippls init` prints: what it created or left as it was, a warning when
// `claude` is not on PATH, and the next steps.
export const initReport = (outcome: InitOutcome): ReadonlyArray<string> => [
  outcome.createdQueue ? `Created the Queue ${outcome.queue}` : `The Queue ${outcome.queue} already exists`,
  outcome.createdConfig
    ? `Created the Repository config ${outcome.configFile}`
    : `The Repository config ${outcome.configFile} already exists`,
  ...(outcome.createdQueue || outcome.createdConfig ? [] : ['Nothing changed.']),
  ...(outcome.claudeOnPath
    ? []
    : [
        'Warning: no `claude` executable is on PATH. Install Claude Code, or set `executable` on the Claude Harness entry, before the first run.',
      ]),
  '',
  'Next steps:',
  `  1. Write a ticket in ${outcome.queue}, named NN-slug.md, such as 01-first-ticket.md.`,
  `  2. Run \`rippls\` from ${outcome.folder}, or a folder below it.`,
];
