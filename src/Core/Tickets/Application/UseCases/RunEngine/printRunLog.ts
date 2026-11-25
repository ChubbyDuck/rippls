import { Console, Effect, Option } from 'effect';

import { countRunLogEntries } from '~/Core/Tickets/Domain/Services/countRunLogEntries';
import { RunLog } from '~/Core/Tickets/Ports/RunLog';

const entriesOf = (count: number) => (count === 1 ? '1 entry' : `${count} entries`);

// The Run Log as the Agents left it, with its entry count. A run whose Agents left
// nothing has no Run Log, and prints nothing. A Run Log that cannot be read is
// logged, and the run ends as it would have.
export const printRunLog = Effect.gen(function* () {
  const runLog = yield* RunLog;
  const content = yield* runLog.read;
  if (Option.isNone(content)) {
    return;
  }
  const entries = entriesOf(countRunLogEntries(content.value));
  yield* Console.log(`Run Log at ${runLog.path}, with ${entries}:\n\n${content.value.trimEnd()}`);
}).pipe(Effect.catchTag('RunLogError', (error) => Console.error(error.message)));
