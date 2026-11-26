import { expect, test } from 'vitest';

import { printsOnly } from './index.ts';

test.each([['--help'], ['-h'], ['--version'], ['-v'], ['status', '--help'], ['--limit', '1', '-h']])(
  'arguments %s only print, so they run with no services of a run',
  (...args) => {
    expect(printsOnly(args)).toBe(true);
  }
);

test.each([[], ['status'], ['--wizard'], ['--', '--help'], ['retry', '--', '-v']])(
  'arguments %s run a command, so they need the services of a run',
  (...args) => {
    expect(printsOnly(args)).toBe(false);
  }
);
