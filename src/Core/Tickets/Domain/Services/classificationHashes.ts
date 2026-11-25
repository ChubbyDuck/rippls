import { createHash } from 'node:crypto';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** The hash of a ticket's text, which its Classification holds against. */
export const textHashOf = (text: string): string => sha256(text);

/**
 * The hash of the done set, which a blocked Classification holds against: the
 * names of the done tickets, in any order.
 */
export const doneHashOf = (doneNames: readonly string[]): string =>
  sha256(JSON.stringify([...doneNames].toSorted()));
