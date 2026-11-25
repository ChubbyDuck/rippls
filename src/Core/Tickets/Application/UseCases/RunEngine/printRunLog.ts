import { Console, Effect, Option } from 'effect';

import { runLogEntries } from '~/Core/Tickets/Domain/Services/runLogEntries';
import { RunLog } from '~/Core/Tickets/Ports/RunLog';

const entriesOf = (count: number) => (count === 1 ? '1 entry' : `${count} entries`);

// The Run Log as the Agents left it, with its entry count. A run whose Agents left
// nothing has no Run Log, and prints nothing. A Run Log that cannot be read is
// logged, and the run ends as it would have.
export const printRunLog = RunLog.pipe(
  Effect.flatMap((runLog) =>
    runLog.read.pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (content) =>
            Console.log(`Run Log at ${runLog.path}, with ${entriesOf(runLogEntries(content))}:\n\n${content.trimEnd()}`),
        })
      )
    )
  ),
  Effect.catchTag('RunLogError', (error) => Console.error(error.message))
);
