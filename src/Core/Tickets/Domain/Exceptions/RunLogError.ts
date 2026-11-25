import { Data } from 'effect';

export class RunLogError extends Data.TaggedError('RunLogError')<{
  readonly path: string;
  readonly cause: unknown;
}> {
  override get message() {
    return `The Run Log at ${this.path} cannot be used: ${String(this.cause)}`;
  }
}
