import { Context, type Effect, type Option } from 'effect';

import type { RunLogError } from '~/Core/Tickets/Domain/Exceptions/RunLogError';

/**
 * The file one Engine run leaves for a human, with the Questions and Follow-ups its
 * Agents wrote. The Engine never writes an entry: Agents append to the file at its
 * path, which is the same for every Workspace.
 */
export class RunLog extends Context.Service<
  RunLog,
  {
    /** The absolute path of the run's Run Log, in the Repository Root. */
    readonly path: string;
    /** Creates the folder of the Run Log with its own ignore file, and keeps both when they exist. */
    readonly prepare: Effect.Effect<void, RunLogError>;
    /** The Run Log as the Agents left it, or none when no Agent wrote one. */
    readonly read: Effect.Effect<Option.Option<string>, RunLogError>;
  }
>()('rippls/Core/Tickets/Ports/RunLog') {}
