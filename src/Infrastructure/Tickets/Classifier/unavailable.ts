import { Effect, Layer } from 'effect';

import { ClassifierError } from '~/Core/Tickets/Domain/Exceptions/ClassifierError';
import { Classifier } from '~/Core/Tickets/Ports/Classifier';

/**
 * A Classifier that never judges: every classification fails. It stands in where
 * a Source is not classified, so a call to it shows as a failure. It never
 * guesses a Classification.
 */
export const ClassifierUnavailable = Layer.succeed(Classifier, {
  fingerprint: 'unavailable',
  classify: () => Effect.fail(new ClassifierError({ reason: 'no Classifier is available' })),
});
