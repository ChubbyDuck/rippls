import { ConfigProvider, Duration, Effect, Fiber, Layer, Option, Result } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, test } from 'vitest';

import { defaultStrategies, defaultStrategyPrompt, engineConfigProvider, type StrategyStep } from '~/Core/Shared/Domain/EngineConfig';
import { HarnessRuntimeError } from '~/Core/Shared/Domain/Exceptions/HarnessRuntimeError';
import { SlashCommandNotFound } from '~/Core/Shared/Domain/Exceptions/SlashCommandNotFound';
import type { Harness, HarnessRunOptions, HarnessRunResult } from '~/Core/Shared/Ports/Harness';
import { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import { formatTicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';
import { StrategyRuntimeError } from '~/Core/Tickets/Domain/Exceptions/StrategyRuntimeError';
import type { PromptFacts } from '~/Core/Tickets/Domain/Services/promptTemplate';
import { StrategySelector } from '~/Core/Tickets/Ports/StrategySelector';

import { verdictInstruction, worktreeCircumstances } from './circumstances';
import { configuredStrategy, StrategySelectorLive } from './configured';

const ticket = Ticket.create({
  id: formatTicketId('folder', '7'),
  title: 'Deliver a green ticket',
  project: 'web',
  kind: 'implementation',
  blockedBy: [],
  body: 'BODY',
});

// What the Engine arranged for the session.
const facts: PromptFacts = {
  file: { path: '/repo/.agents/tickets/07-green.md', donePath: '/repo/.agents/tickets/done/07-green.md' },
  baseCommit: 'abc1234',
  runLog: '/repo/.agents/run-logs/2026-11-25T08-30-12.md',
  skipVerify: false,
};

type Handler = (
  prompt: string,
  options: HarnessRunOptions
) => Effect.Effect<HarnessRunResult, HarnessRuntimeError | SlashCommandNotFound>;

type Call = { readonly prompt: string; readonly options: HarnessRunOptions };

const harnessOf = (handler: Handler, name = 'Claude'): { harness: Harness; calls: Call[] } => {
  const calls: Call[] = [];
  const harness: Harness = {
    name,
    model: 'test-model',
    run: (prompt, options) =>
      Effect.suspend(() => {
        calls.push({ prompt, options });
        return handler(prompt, options);
      }),
  };
  return { harness, calls };
};

const succeeding: Handler = () => Effect.succeed({ completionSignal: undefined });

// A verdict step reads these signals in turn; every other step emits none.
const verdicts = (signals: (string | undefined)[]): Handler => {
  let index = 0;
  return (_prompt, options) =>
    Effect.succeed({ completionSignal: options.completionSignal === undefined ? undefined : signals[index++] });
};

const run = (steps: readonly StrategyStep[], harness: Harness) =>
  Effect.runPromise(configuredStrategy('implementation', steps).run(ticket, harness, facts));

// The reason of the Escalation that a failed Strategy causes.
const reasonOf = (outcome: Result.Result<void, StrategyRuntimeError | SlashCommandNotFound>) =>
  Result.getFailure(outcome).pipe(Option.map((error) => error.message));

const verdictStep: StrategyStep = { prompt: 'Judge {{id}}.', verdict: true, retries: 1 };

test('the Harness receives the rendered prompts in order, each with its own model demand', async () => {
  const { harness, calls } = harnessOf(succeeding);

  const outcome = await run(
    [
      { prompt: 'Implement {{id}} of {{project}}: {{title}}\n\n{{body}}', model: { tier: 'high' } },
      { prompt: 'Review {{title}}.', model: { fast: true, tier: 'low' } },
      { prompt: 'Summarize.' },
    ],
    harness
  );

  expect(Result.isSuccess(outcome)).toBe(true);
  expect(calls).toEqual([
    {
      prompt: `Implement folder:7 of web: Deliver a green ticket\n\nBODY\n\n${worktreeCircumstances}`,
      options: { label: 'ticket-folder:7-step-1', model: { tier: 'high' } },
    },
    {
      prompt: `Review Deliver a green ticket.\n\n${worktreeCircumstances}`,
      options: { label: 'ticket-folder:7-step-2', model: { fast: true, tier: 'low' } },
    },
    { prompt: `Summarize.\n\n${worktreeCircumstances}`, options: { label: 'ticket-folder:7-step-3' } },
  ]);
});

test('a step sends its prompt for the selected Harness, and the general prompt to any other Harness', async () => {
  const steps: StrategyStep[] = [{ prompt: 'Implement {{id}}.', prompts: { Claude: '/implement {{id}}', Codex: '$implement {{id}}' } }];
  const claude = harnessOf(succeeding, 'Claude');
  const cursor = harnessOf(succeeding, 'Cursor');

  await run(steps, claude.harness);
  await run(steps, cursor.harness);

  expect(claude.calls.map((call) => call.prompt)).toEqual([`/implement folder:7\n\n${worktreeCircumstances}`]);
  expect(cursor.calls.map((call) => call.prompt)).toEqual([`Implement folder:7.\n\n${worktreeCircumstances}`]);
});

test('a verdict step asks for the signals, and a pass continues to the next step', async () => {
  const { harness, calls } = harnessOf(verdicts(['VERDICT:PASS']));

  const outcome = await run([verdictStep, { prompt: 'After.' }], harness);

  expect(Result.isSuccess(outcome)).toBe(true);
  expect(calls).toEqual([
    {
      prompt: `Judge folder:7.\n\n${worktreeCircumstances}\n\n${verdictInstruction}`,
      options: { label: 'ticket-folder:7-step-1', completionSignal: ['VERDICT:PASS', 'VERDICT:FAIL'] },
    },
    { prompt: `After.\n\n${worktreeCircumstances}`, options: { label: 'ticket-folder:7-step-2' } },
  ]);
});

test('a failed verdict runs the step again, and a pass on the retry succeeds', async () => {
  const { harness, calls } = harnessOf(verdicts(['VERDICT:FAIL', 'VERDICT:PASS']));

  const outcome = await run([verdictStep], harness);

  expect(Result.isSuccess(outcome)).toBe(true);
  expect(calls.map((call) => call.options.label)).toEqual(['ticket-folder:7-step-1', 'ticket-folder:7-step-1']);
});

test('a verdict that is not a pass after every retry fails the Strategy and runs no further step', async () => {
  const { harness, calls } = harnessOf(verdicts(['VERDICT:FAIL', undefined, 'VERDICT:PASS']));

  const outcome = await run([{ prompt: 'Before.' }, verdictStep, { prompt: 'After.' }], harness);

  expect(outcome).toEqual(Result.fail(new StrategyRuntimeError({ step: 2, failure: 'verdict other than pass' })));
  expect(reasonOf(outcome)).toEqual(Option.some('strategy failure: step 2, verdict other than pass'));
  expect(calls.map((call) => call.options.label)).toEqual([
    'ticket-folder:7-step-1',
    'ticket-folder:7-step-2',
    'ticket-folder:7-step-2',
  ]);
});

test('a verdict step with no retry count fails on the first verdict that is not a pass', async () => {
  const { harness, calls } = harnessOf(verdicts(['VERDICT:FAIL']));

  const outcome = await run([{ prompt: 'Judge.', verdict: true }], harness);

  expect(outcome).toEqual(Result.fail(new StrategyRuntimeError({ step: 1, failure: 'verdict other than pass' })));
  expect(calls).toHaveLength(1);
});

test('the time limit ends a step, which then counts as failed', async () => {
  const { harness, calls } = harnessOf((_prompt, options) =>
    options.completionSignal === undefined ? Effect.succeed({ completionSignal: undefined }) : Effect.never
  );

  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* configuredStrategy('implementation', [
        { prompt: 'Before.' },
        { prompt: 'Judge.', verdict: true, timeLimit: Duration.minutes(10), retries: 1 },
        { prompt: 'After.' },
      ])
        .run(ticket, harness, facts)
        .pipe(Effect.forkChild);
      yield* TestClock.adjust('10 minutes');
      yield* TestClock.adjust('10 minutes');
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer()))
  );

  expect(outcome).toEqual(Result.fail(new StrategyRuntimeError({ step: 2, failure: 'time limit reached' })));
  expect(reasonOf(outcome)).toEqual(Option.some('strategy failure: step 2, time limit reached'));
  expect(calls.map((call) => call.options.label)).toEqual([
    'ticket-folder:7-step-1',
    'ticket-folder:7-step-2',
    'ticket-folder:7-step-2',
  ]);
});

test('a Harness error fails the Strategy and runs no further step', async () => {
  const { harness, calls } = harnessOf((prompt) =>
    prompt.startsWith('Implement.') ? Effect.fail(new HarnessRuntimeError({})) : Effect.succeed({ completionSignal: undefined })
  );

  const outcome = await run([{ prompt: 'Before.' }, { prompt: 'Implement.' }, { prompt: 'After.' }], harness);

  expect(outcome).toEqual(Result.fail(new StrategyRuntimeError({ step: 2, failure: 'Harness error' })));
  expect(reasonOf(outcome)).toEqual(Option.some('strategy failure: step 2, Harness error'));
  expect(calls).toHaveLength(2);
});

test('a slash command that the session does not have comes back as it is, with no retry and no further step', async () => {
  const { harness, calls } = harnessOf((prompt) =>
    prompt.startsWith('/implement') ? Effect.fail(new SlashCommandNotFound({ command: 'implement' })) : succeeding(prompt, { label: '' })
  );

  const outcome = await run([{ prompt: 'Before.' }, { prompt: '/implement {{id}}', retries: 2 }, { prompt: 'After.' }], harness);

  expect(outcome).toEqual(Result.fail(new SlashCommandNotFound({ command: 'implement' })));
  expect(calls).toHaveLength(2);
});

test('a failed step holds the session of its last run, for a Harness error and for a verdict other than pass', async () => {
  const { harness: erring } = harnessOf(() => Effect.fail(new HarnessRuntimeError({ session: 'session-erring' })));
  const { harness: failing } = harnessOf(() =>
    Effect.succeed({ completionSignal: 'VERDICT:FAIL', session: 'session-failing', finalMessage: 'VERDICT:FAIL' })
  );

  expect(await run([{ prompt: 'Implement.' }], erring)).toEqual(
    Result.fail(new StrategyRuntimeError({ step: 1, failure: 'Harness error', session: 'session-erring' }))
  );
  expect(await run([verdictStep], failing)).toEqual(
    Result.fail(new StrategyRuntimeError({ step: 1, failure: 'verdict other than pass', session: 'session-failing' }))
  );
});

test("a verdict other than pass carries the Agent's own reason: the last paragraph of its final message without the signal, on one line", async () => {
  const { harness } = harnessOf(() =>
    Effect.succeed({
      completionSignal: 'VERDICT:FAIL',
      session: 'session-failing',
      finalMessage: 'I read the ticket and the code.\n\nTicket 12 blocks this one\nand is not done.\n\nVERDICT:FAIL',
    })
  );

  const outcome = await run([{ prompt: 'Judge.', verdict: true }], harness);

  expect(reasonOf(outcome)).toEqual(
    Option.some('strategy failure: step 1, verdict other than pass: Ticket 12 blocks this one and is not done.')
  );
});

test('a prompt refers to the facts of the session', async () => {
  const { harness, calls } = harnessOf(succeeding);

  await run([{ prompt: '{{ticketPath}} {{donePath}} {{baseCommit}} {{runLog}} {{skipVerify}}' }], harness);

  expect(calls[0]?.prompt).toBe(
    '/repo/.agents/tickets/07-green.md /repo/.agents/tickets/done/07-green.md abc1234 ' +
      `/repo/.agents/run-logs/2026-11-25T08-30-12.md false\n\n${worktreeCircumstances}`
  );
});

// Selects the Strategy of a Ticket Kind and runs it, so the test sees its prompts.
const selectAndRun = (entries: Record<string, unknown>, kind: Ticket['kind']) => {
  const { harness, calls } = harnessOf(verdicts(['VERDICT:PASS']));
  return Effect.runPromise(
    StrategySelector.use((selector) => selector.select(kind)).pipe(
      Effect.tap((strategy) => strategy.run(ticket, harness, facts)),
      Effect.map((strategy) => ({ name: strategy.name, prompts: calls.map((call) => call.prompt) })),
      Effect.provide(StrategySelectorLive.pipe(Layer.provide(ConfigProvider.layer(engineConfigProvider(entries))))),
      Effect.result
    )
  );
};

const kinds = ['implementation', 'research', 'prototype', 'grilling', 'task'] as const;

test('with no Strategies configured, every Ticket Kind runs the Default Strategy: one verdict step', async () => {
  for (const kind of kinds) {
    const selected = Result.getOrThrow(await selectAndRun({}, kind));

    expect(selected.name).toBe('default');
    expect(selected.prompts).toHaveLength(1);
    expect(selected.prompts[0]).toContain(verdictInstruction);
    expect(selected.prompts[0]).toContain('Ticket folder:7: Deliver a green ticket\n\nBODY');
  }
});

test('the prompt of the Default Strategy names the ticket, its done path, the base commit, and the Run Log', async () => {
  const [prompt] = Result.getOrThrow(await selectAndRun({}, 'implementation')).prompts;

  expect(prompt).toContain('- TICKET_PATH: /repo/.agents/tickets/07-green.md');
  expect(prompt).toContain('- DONE_TICKET_PATH: /repo/.agents/tickets/done/07-green.md');
  expect(prompt).toContain('- BASE_COMMIT: abc1234');
  expect(prompt).toContain('- RUN_LOG: /repo/.agents/run-logs/2026-11-25T08-30-12.md');
  expect(prompt).toContain('- SKIP_VERIFY: false');
  expect(prompt).toContain('Append under a `## folder:7 — Deliver a green ticket` heading');
});

test('the prompt of the Default Strategy takes the steps of the loop in order, and leaves the move to done to Rippls', () => {
  const order = [
    '1. Implement the acceptance criteria in the ticket, and verify.',
    '2. Commit the implementation',
    '3. Review every commit since BASE_COMMIT',
    '4. Fix the findings of the review, and verify.',
    '5. Run the end-to-end suite once',
    '6. Commit everything that is left',
    '7. Tick the acceptance criteria that are met in TICKET_PATH',
  ].map((step) => defaultStrategyPrompt.indexOf(step));

  expect(order).not.toContain(-1);
  expect(order).toEqual([...order].sort((left, right) => left - right));
  expect(defaultStrategyPrompt).toContain('Rippls moves it to DONE_TICKET_PATH once the session passes');
  expect(defaultStrategyPrompt).toContain('{{verify}}');
  for (const kind of ['**Question:**', '**Follow-up:**']) {
    expect(defaultStrategyPrompt).toContain(kind);
  }
});

test('no prompt in the default Strategies starts with a slash command or names a skill', () => {
  const steps = Object.values(defaultStrategies).flat();

  expect(steps.length).toBeGreaterThan(0);
  for (const step of steps) {
    expect(step.prompt.trimStart()).not.toMatch(/^\//);
    expect(step.prompt).not.toMatch(/\bskill\b|\s\/[a-z-]+\s/);
    expect(step.prompts).toBeUndefined();
  }
});

test('strategies.default overrides the Default Strategy, and a Ticket Kind\'s own Strategy wins for that Kind', async () => {
  const strategies = { default: [{ prompt: '/implement {{ticketPath}}' }], research: [{ prompt: 'Research {{id}}.' }] };

  const implementation = Result.getOrThrow(await selectAndRun({ strategies }, 'implementation'));
  const research = Result.getOrThrow(await selectAndRun({ strategies }, 'research'));

  expect(implementation).toEqual({
    name: 'default',
    prompts: [`/implement /repo/.agents/tickets/07-green.md\n\n${worktreeCircumstances}`],
  });
  expect(research).toEqual({ name: 'research', prompts: [`Research folder:7.\n\n${worktreeCircumstances}`] });
});

test('a Ticket Kind\'s own Strategy keeps the Default Strategy for the other Kinds', async () => {
  const strategies = { implementation: [{ prompt: '/tdd {{id}}' }] };

  const implementation = Result.getOrThrow(await selectAndRun({ strategies }, 'implementation'));
  const task = Result.getOrThrow(await selectAndRun({ strategies }, 'task'));

  expect(implementation.prompts).toEqual([`/tdd folder:7\n\n${worktreeCircumstances}`]);
  expect(task).toEqual(Result.getOrThrow(await selectAndRun({}, 'task')));
});
