import { Effect, Layer } from 'effect';

import { type StrategiesConfig, type StrategyName, type StrategyStep, strategiesConfig } from '~/Core/Shared/Domain/EngineConfig';
import type { Harness, HarnessRunOptions } from '~/Core/Shared/Ports/Harness';
import type { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import { StrategyNotFound } from '~/Core/Tickets/Domain/Exceptions/StrategyNotFound';
import { type StepFailure, StrategyRuntimeError } from '~/Core/Tickets/Domain/Exceptions/StrategyRuntimeError';
import { type PromptFacts, renderPrompt } from '~/Core/Tickets/Domain/Services/promptTemplate';
import type { Strategy } from '~/Core/Tickets/Ports/Strategy';
import { StrategySelector } from '~/Core/Tickets/Ports/StrategySelector';

import { VERDICT_FAIL, VERDICT_PASS, verdictInstruction, worktreeCircumstances } from './circumstances';

// The prompt of a step for the selected Harness: its own prompt when the step has
// one, and the general prompt otherwise. The Engine appends the facts it arranged,
// and for a verdict step the signals it reads back.
const promptOf = (step: StrategyStep, ticket: Ticket, harness: Harness, facts: PromptFacts): string => {
  const prompts: Readonly<Record<string, string | undefined>> = step.prompts ?? {};
  const prompt = `${renderPrompt(prompts[harness.name] ?? step.prompt, ticket, facts)}\n\n${worktreeCircumstances}`;
  return step.verdict === true ? `${prompt}\n\n${verdictInstruction}` : prompt;
};

const optionsOf = (step: StrategyStep, ticket: Ticket, index: number): HarnessRunOptions => ({
  label: `ticket-${ticket.id}-step-${index + 1}`,
  ...(step.model === undefined ? {} : { model: step.model }),
  ...(step.verdict === true ? { completionSignal: [VERDICT_PASS, VERDICT_FAIL] } : {}),
});

// The Agent's own reason for a verdict other than pass: the last paragraph of its
// final message without the signals, on one line, as the verdict instruction asks.
// A summary of the work before it stays out of the Escalation. None when the
// message says nothing else.
const agentReasonOf = (finalMessage: string | undefined): string | undefined => {
  const paragraphs = (finalMessage ?? '')
    .replaceAll(VERDICT_PASS, '')
    .replaceAll(VERDICT_FAIL, '')
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
    .filter((paragraph) => paragraph !== '');
  return paragraphs.at(-1);
};

// One step: a Harness run within the time limit and, for a verdict step, the pass
// signal. Anything else fails the step, which runs again up to its retry count.
// The failure names the step by its position and the way its last run failed, and
// holds the session of that run when the Harness told it, and for a verdict other
// than pass the Agent's own reason. A slash command that the session does not list
// fails the step at once, as it is: no retry would find it.
const runStep = (step: StrategyStep, ticket: Ticket, harness: Harness, facts: PromptFacts, index: number) => {
  const failed = (failure: StepFailure, session?: string, agentReason?: string) =>
    new StrategyRuntimeError({
      step: index + 1,
      failure,
      ...(session === undefined ? {} : { session }),
      ...(agentReason === undefined ? {} : { agentReason }),
    });
  const run = harness
    .run(promptOf(step, ticket, harness, facts), optionsOf(step, ticket, index))
    .pipe(
      Effect.mapError((error) =>
        error._tag === 'SlashCommandNotFound' ? error : failed('Harness error', error.session)
      )
    );
  const limited =
    step.timeLimit === undefined
      ? run
      : run.pipe(Effect.timeoutOrElse({ duration: step.timeLimit, orElse: () => Effect.fail(failed('time limit reached')) }));
  return limited.pipe(
    Effect.filterOrFail(
      (result) => step.verdict !== true || result.completionSignal === VERDICT_PASS,
      (result) => failed('verdict other than pass', result.session, agentReasonOf(result.finalMessage))
    ),
    Effect.retry({ times: step.retries ?? 0, while: (error) => error._tag === 'StrategyRuntimeError' }),
    Effect.withSpan('strategy.step', { attributes: { step: index + 1, verdict: step.verdict === true } })
  );
};

// A configured Strategy: the Default Strategy, or the Strategy of a Ticket Kind,
// named after it. It runs the steps in order in the same Workspace. A failed step
// fails the Strategy and runs no further step. The port never fails, so every
// outcome is a Result value.
export const configuredStrategy = (name: StrategyName, steps: readonly StrategyStep[]): Strategy => ({
  name,
  run: (ticket, harness, facts) =>
    Effect.forEach(steps, (step, index) => runStep(step, ticket, harness, facts, index), { discard: true }).pipe(
      Effect.result
    ),
});

const strategySelectorOf = (strategies: StrategiesConfig): StrategySelector['Service'] => ({
  select: (kind) => {
    const own = strategies[kind];
    if (own !== undefined) {
      return Effect.succeed(configuredStrategy(kind, own));
    }
    return strategies.default === undefined
      ? Effect.fail(new StrategyNotFound({ kind }))
      : Effect.succeed(configuredStrategy('default', strategies.default));
  },
});

// Selects the Strategy of a Ticket Kind: the one config gives the Kind, or else the
// Default Strategy, as Rippls ships it or as config sets it.
export const StrategySelectorLive = Layer.effect(StrategySelector, Effect.map(strategiesConfig, strategySelectorOf));
