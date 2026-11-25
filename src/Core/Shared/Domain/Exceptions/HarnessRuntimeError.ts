import { Data } from 'effect';

/** A Harness run failed. It holds the session of the Agent that failed, for a Harness that tells it. */
export class HarnessRuntimeError extends Data.TaggedError('HarnessRuntimeError')<{
  readonly session?: string;
}> {}
