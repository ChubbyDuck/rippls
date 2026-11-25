import { Effect, Layer, Option } from 'effect';

import { RunLog } from '~/Core/Tickets/Ports/RunLog';

/**
 * A Run Log held in memory, at the given path. `prepared` counts the runs that
 * prepared its folder. `append` writes an entry as an Agent does; until then
 * `content` is undefined, as for a file that no Agent wrote.
 */
export const makeRunLogMemory = (path = '/repo/.agents/run-logs/2026-11-25T18-24-50.123Z.md') => {
  const state: { prepared: number; content: string | undefined } = { prepared: 0, content: undefined };
  const append = (text: string) => {
    state.content = `${state.content ?? ''}${text}`;
  };
  const layer = Layer.succeed(RunLog, {
    path,
    prepare: Effect.sync(() => {
      state.prepared += 1;
    }),
    read: Effect.sync(() => Option.fromUndefinedOr(state.content)),
  });
  return { layer, path, state, append };
};
