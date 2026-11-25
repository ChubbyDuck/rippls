import type { Effect } from 'effect';

import type { HarnessRuntimeError } from '~/Core/Shared/Domain/Exceptions/HarnessRuntimeError';
import type { SlashCommandNotFound } from '~/Core/Shared/Domain/Exceptions/SlashCommandNotFound';

export const modelTiers = ['low', 'mid', 'high'] as const;

export type ModelTier = (typeof modelTiers)[number];

export const modelGenerations = ['current', 'previous'] as const;

export type ModelGeneration = (typeof modelGenerations)[number];

// Harness-agnostic filter. Each provided field must match. Omitted fields do not constrain.
export interface ModelDemand {
  readonly tier?: ModelTier;
  readonly fast?: boolean;
  readonly generation?: ModelGeneration;
}

export interface HarnessRunOptions {
  // Names the per-run log file, so several runs of one ticket do not overwrite each other.
  readonly label: string;
  // Substrings the harness can emit to signal an outcome. The matched one is returned.
  readonly completionSignal?: readonly string[];
  // Directory of the already-created ticket worktree the harness runs in.
  readonly cwd?: string;
  // Shared model filter for this run. When omitted, the harness's default model is used.
  readonly model?: ModelDemand;
  // Whether the run prints its session in the terminal as it works, for a Harness
  // that can. The log file is written either way.
  readonly live?: boolean;
}

export interface HarnessRunResult {
  // The matched completion signal, or undefined when the harness emitted none.
  readonly completionSignal: string | undefined;
  // The identity of the Agent's session, for a Harness that tells it.
  readonly session?: string;
  // The Agent's final message, for a Harness that tells it.
  readonly finalMessage?: string;
}

// A reusable coding integration. Each run invokes a new Agent using the selected model.
export interface Harness {
  readonly name: string;
  // The default model for this harness. Always available; a run demand may pick another.
  readonly model: string;
  // A Harness that can check a slash command before it sends the prompt fails with
  // SlashCommandNotFound when the session does not list it.
  readonly run: (
    prompt: string,
    options: HarnessRunOptions
  ) => Effect.Effect<HarnessRunResult, HarnessRuntimeError | SlashCommandNotFound>;
}
