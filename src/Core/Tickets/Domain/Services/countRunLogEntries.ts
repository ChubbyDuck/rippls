const ENTRY = /^[-*+] /;

/**
 * The number of entries in a Run Log: one per top-level bullet, whatever heading
 * it sits under. A nested bullet belongs to the entry above it.
 */
export const countRunLogEntries = (content: string): number =>
  content.split('\n').filter((line) => ENTRY.test(line)).length;
