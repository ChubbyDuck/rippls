import { Data } from 'effect';

/**
 * The Classifier failed, or gave an answer that is not exactly one known
 * Classification per ticket sent. A Classification is never guessed.
 */
export class ClassifierError extends Data.TaggedError('ClassifierError')<{
  readonly reason: string;
  readonly cause?: unknown;
}> {
  override get message(): string {
    return `The Classifier failed: ${this.reason}`;
  }
}
