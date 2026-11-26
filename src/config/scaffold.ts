import { Duration } from 'effect';
import { stringify } from 'yaml';

import {
  defaultCheckConfig,
  defaultClassifierConfig,
  defaultCommitConfig,
  defaultEngineConfig,
  defaultPollInterval,
  defaultStrategies,
  defaultWorkspace,
  isClassified,
  viaOf,
} from '~/Core/Shared/Domain/EngineConfig';
import { fallbackHitl } from '~/Core/Tickets/Domain/Entities/Ticket/properties/Hitl';
import { defaultTicketKind } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketKind';

// The name of the config file that `rippls init` writes.
export const SCAFFOLDED_CONFIG_FILE = 'rippls.config.yaml';

// A duration as config writes it, such as `10 minutes`.
const durationText = (duration: Duration.Duration): string => {
  const millis = Duration.toMillis(duration);
  return millis % 60_000 === 0 ? `${millis / 60_000} minutes` : `${millis / 1000} seconds`;
};

// Every key that has a default, set to that default. A key with no default, such as
// `idleTimeout` or `check.command`, is left out.
export const defaultFileConfig = {
  workspace: defaultWorkspace,
  harnesses: defaultEngineConfig.harnesses.map((harness) => ({ ...harness, via: viaOf(harness) })),
  schedule: defaultEngineConfig.schedule,
  pollInterval: durationText(defaultPollInterval),
  defaultKind: defaultTicketKind,
  source: { _tag: 'folder', defaultHitl: fallbackHitl, classify: isClassified({ _tag: 'folder' }) },
  classifier: defaultClassifierConfig,
  check: {
    timeLimit: durationText(defaultCheckConfig.timeLimit),
    fixAttempts: defaultCheckConfig.fixAttempts,
    fixPrompt: defaultCheckConfig.fixPrompt,
  },
  commit: defaultCommitConfig,
  strategies: defaultStrategies,
};

const header = [
  '# The Repository config of Rippls. It overrides the User config key by key.',
  '# Every line below is a default, commented out. To change one, uncomment it with',
  '# the keys it sits under.',
];

// The defaults as YAML, every line a comment.
export const commentedDefaults = stringify(defaultFileConfig, { lineWidth: 0 })
  .trimEnd()
  .split('\n')
  .map((line) => (line === '' ? '#' : `# ${line}`))
  .join('\n');

// The config file that `rippls init` writes: no key is set, and every default is a
// commented line.
export const scaffoldedConfig = `${header.join('\n')}\n\n${commentedDefaults}\n`;
