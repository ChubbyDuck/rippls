import { Effect } from 'effect';
import { expect, test } from 'vitest';

import {
  classificationPromptOf,
  classificationSchema,
  classifierFingerprintOf,
  classifierOptionsOf,
  classifierSystemPrompt,
  readClassifierAnswer,
} from './agentSdk';

const sent = ['01-a.md', 'feature/02-b.md', '03-c.md'];

const read = (output: unknown) => Effect.runSync(readClassifierAnswer(output, sent));

const failureOf = (output: unknown) => Effect.runSync(readClassifierAnswer(output, sent).pipe(Effect.flip)).message;

const answer = (ticket: string, classification = 'ready') => ({ ticket, classification, reason: 'no blockers' });

test('a valid answer gives one Classification per ticket, in the order sent, whatever order it used', () => {
  expect(
    read({
      tickets: [
        { ticket: '03-c.md', classification: 'ready', reason: 'no blockers' },
        { ticket: '01-a.md', classification: 'hitl', reason: ' grilling ticket ' },
        { ticket: 'feature/02-b.md', classification: 'blocked', reason: '01 not done' },
      ],
    })
  ).toEqual([
    { name: '01-a.md', classification: 'hitl', reason: 'grilling ticket' },
    { name: 'feature/02-b.md', classification: 'blocked', reason: '01 not done' },
    { name: '03-c.md', classification: 'ready', reason: 'no blockers' },
  ]);
});

test('a missing ticket is an error', () => {
  expect(failureOf({ tickets: [answer('01-a.md'), answer('03-c.md')] })).toBe(
    'The Classifier failed: it gave no Classification for feature/02-b.md'
  );
});

test('an unknown ticket is an error', () => {
  expect(failureOf({ tickets: [...sent.map((name) => answer(name)), answer('04-d.md')] })).toBe(
    'The Classifier failed: it classified a ticket that was not sent, 04-d.md'
  );
});

test('a repeated ticket is an error', () => {
  expect(failureOf({ tickets: [...sent.map((name) => answer(name)), answer('01-a.md', 'hitl')] })).toBe(
    'The Classifier failed: it classified 01-a.md more than once'
  );
});

test('an unknown Classification is an error', () => {
  expect(failureOf({ tickets: sent.map((name) => answer(name, 'maybe')) })).toContain(
    'The Classifier failed: it gave an answer outside its schema'
  );
});

test('an answer with no list of tickets is an error', () => {
  expect(failureOf(undefined)).toContain('it gave an answer outside its schema');
  expect(failureOf({ verdicts: [] })).toContain('it gave an answer outside its schema');
});

const judge = { model: 'haiku', effort: 'low', systemPrompt: classifierSystemPrompt, schema: classificationSchema } as const;

test('the fingerprint changes with the model, the effort, the prompt, or the schema', () => {
  const fingerprint = classifierFingerprintOf(judge);

  expect(classifierFingerprintOf({ ...judge })).toBe(fingerprint);
  expect(classifierFingerprintOf({ ...judge, model: 'sonnet' })).not.toBe(fingerprint);
  expect(classifierFingerprintOf({ ...judge, effort: 'high' })).not.toBe(fingerprint);
  expect(classifierFingerprintOf({ ...judge, systemPrompt: `${classifierSystemPrompt} ` })).not.toBe(fingerprint);
  expect(
    classifierFingerprintOf({ ...judge, schema: { ...classificationSchema, required: [] } })
  ).not.toBe(fingerprint);
});

test('the options run the configured model and effort with the Classifier prompt, no tools, no setting sources, an unsaved session, and the schema', () => {
  expect(
    classifierOptionsOf({
      executable: '/usr/local/bin/claude',
      cwd: '/repo',
      env: { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', PATH: '/usr/bin' },
      model: 'haiku',
      effort: 'low',
    })
  ).toEqual({
    pathToClaudeCodeExecutable: '/usr/local/bin/claude',
    cwd: '/repo',
    env: { PATH: '/usr/bin' },
    model: 'haiku',
    effort: 'low',
    systemPrompt: classifierSystemPrompt,
    tools: [],
    settingSources: [],
    persistSession: false,
    outputFormat: { type: 'json_schema', schema: classificationSchema },
  });
});

test('the schema allows the three Classifications only', () => {
  expect(classificationSchema.properties.tickets.items.properties.classification.enum).toEqual([
    'ready',
    'hitl',
    'blocked',
  ]);
});

test('the prompt gives the open tickets in full, in processing order, and the done ones by name', () => {
  const prompt = classificationPromptOf(
    [
      { name: '01-a.md', text: '# 01: A\n\n**Blocked by:** None\n' },
      { name: 'feature/02-b.md', text: '# 02: B\n' },
    ],
    ['done/00-z.md']
  );

  expect(prompt).toContain('<ticket name="01-a.md">\n# 01: A\n\n**Blocked by:** None\n</ticket>');
  expect(prompt.indexOf('01-a.md')).toBeLessThan(prompt.indexOf('feature/02-b.md'));
  expect(prompt).toContain('Done tickets:\n- done/00-z.md');
  expect(prompt).toContain('each of the 2 tickets above');
  expect(classificationPromptOf([{ name: '01-a.md', text: 'x' }], [])).toContain('Done tickets:\n(none)');
});
