import { Data } from 'effect';

/** No Git repository contains the folder where Rippls started. */
export class RepositoryRootNotFound extends Data.TaggedError('RepositoryRootNotFound') {
  override get message(): string {
    return 'No Git repository contains the current folder: Rippls runs inside a Git repository.';
  }
}
