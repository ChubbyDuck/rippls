import { Effect, Layer } from 'effect';

import { ClassifierError } from '~/Core/Tickets/Domain/Exceptions/ClassifierError';
import { Classifier } from '~/Core/Tickets/Ports/Classifier';

/**
 * The Classifier while Rippls has no adapter for it: every Source is unclassified
 * by default, and a Source configured with `classify` fails on its first ticket to
 * judge, so a Drain halts with why. It never guesses a Classification.
 */
export const ClassifierUnavailable = Layer.succeed(Classifier, {
  fingerprint: 'unavailable',
  classify: () =>
    Effect.fail(
      new ClassifierError({ reason: 'Rippls has no Classifier adapter yet, so set `classify` to false on the Source' })
    ),
});
