import { Data } from 'effect';

// The Run Log, or its folder, at `path` cannot be prepared or read.
export class RunLogError extends Data.TaggedError('RunLogError')<{
  readonly path: string;
  readonly cause: unknown;
}> {
  override get message() {
    return `The Run Log cannot be used at ${this.path}: ${String(this.cause)}`;
  }
}
