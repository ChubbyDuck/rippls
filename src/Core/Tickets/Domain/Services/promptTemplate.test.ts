import { expect, test } from 'vitest';

import { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import { formatTicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';

import { type PromptFacts, renderPrompt, skipVerifyInstruction, verifyInstruction } from './promptTemplate';

const ticket = Ticket.create({
  id: formatTicketId('folder', 'auth/7'),
  title: 'Add login',
  project: 'web',
  body: 'The body.',
});

const facts: PromptFacts = {
  file: { path: '/repo/.agents/tickets/auth/07-login.md', donePath: '/repo/.agents/tickets/auth/done/07-login.md' },
  baseCommit: 'abc1234',
  runLog: '/repo/.agents/run-logs/2026-11-25T08-30-12.md',
  skipVerify: false,
};

test('renderPrompt fills the identity, Title, body, and Project of the ticket', () => {
  expect(renderPrompt('{{id}} | {{ title }} | {{project}}\n{{body}}', ticket, facts)).toBe(
    'folder:auth/7 | Add login | web\nThe body.'
  );
});

test('renderPrompt fills an empty Project for a ticket without one', () => {
  const loose = Ticket.create({ id: formatTicketId('folder', '7'), title: 'Add login', body: '' });

  expect(renderPrompt('/commit {{project}} ticket-{{id}}', loose, facts)).toBe('/commit  ticket-folder:7');
});

test('renderPrompt fills the paths of the ticket, the base commit, the Run Log, and whether verify is skipped', () => {
  expect(renderPrompt('{{ticketPath}} {{donePath}} {{baseCommit}} {{runLog}} {{skipVerify}}', ticket, facts)).toBe(
    '/repo/.agents/tickets/auth/07-login.md /repo/.agents/tickets/auth/done/07-login.md abc1234 ' +
      '/repo/.agents/run-logs/2026-11-25T08-30-12.md false'
  );
});

test('renderPrompt fills empty paths for a ticket in no file, and an empty base commit before the first commit', () => {
  expect(renderPrompt('[{{ticketPath}}][{{donePath}}][{{baseCommit}}]', ticket, { runLog: '/log.md', skipVerify: false })).toBe(
    '[][][]'
  );
});

test('renderPrompt fills the verify instruction, which --skip-verify swaps for one that skips verify and the end-to-end run', () => {
  expect(renderPrompt('{{verify}}', ticket, facts)).toBe(verifyInstruction);
  expect(renderPrompt('{{verify}} {{skipVerify}}', ticket, { ...facts, skipVerify: true })).toBe(
    `${skipVerifyInstruction} true`
  );
  expect(skipVerifyInstruction).toContain('skip the verify step and the end-to-end run');
});

test('renderPrompt leaves any other placeholder as written', () => {
  expect(renderPrompt('Commit {{ticket}} of {{id}} {{valueOf}}', ticket, facts)).toBe(
    'Commit {{ticket}} of folder:auth/7 {{valueOf}}'
  );
});
