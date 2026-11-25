import { expect, test } from 'vitest';

import { countRunLogEntries } from './countRunLogEntries';

test('a Run Log has one entry per top-level bullet, under every ticket heading', () => {
  const content = [
    '## 01-first.md',
    '',
    '- **Question:** keep the flag or drop it? Kept it.',
    '- **Follow-up:** the status line wraps at 80 columns.',
    '  - a detail of the follow-up',
    '',
    '## 02-second.md',
    '',
    '* **Question:** which folder? Took `docs/`.',
    '',
  ].join('\n');

  expect(countRunLogEntries(content)).toBe(3);
});

test('a Run Log with headings and no bullet has no entry', () => {
  expect(countRunLogEntries('## 01-first.md\n\nNothing for the owner.\n')).toBe(0);
});
