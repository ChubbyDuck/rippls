import { Data } from 'effect';

/** How a step of a Strategy fails: a Harness error, its time limit, or a verdict other than pass. */
export type StepFailure = 'Harness error' | 'time limit reached' | 'verdict other than pass';

/**
 * A Strategy failed: the step at its position, counted from one, failed in the
 * given way on its last run. The message is the reason of the Escalation, with the
 * Agent's own reason when its final message gave one. It holds the session of the
 * Agent that failed, when the Harness told it.
 */
export class StrategyRuntimeError extends Data.TaggedError('StrategyRuntimeError')<{
  readonly step: number;
  readonly failure: StepFailure;
  readonly session?: string;
  readonly agentReason?: string;
}> {
  override get message(): string {
    const failure = `strategy failure: step ${this.step}, ${this.failure}`;
    return this.agentReason === undefined ? failure : `${failure}: ${this.agentReason}`;
  }
}
