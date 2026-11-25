import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { run } from '@ai-hero/sandcastle';
import { ConfigProvider, Effect, FileSystem, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { beforeEach, expect, test, vi } from 'vitest';

import { RepositoryRoot } from '~/Core/Shared/Domain/RepositoryRoot';
import { HarnessSelector } from '~/Core/Shared/Ports/HarnessSelector';

import { ConfiguredHarnessesLive } from './configured';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

vi.mock('@ai-hero/sandcastle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ai-hero/sandcastle')>()),
  run: vi.fn(),
}));

const queryMock = vi.mocked(query);
const runMock = vi.mocked(run);

// A session that ends with a successful result.
const succeedingSession = () =>
  Object.assign(
    (async function* () {
      yield { type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: 'session-1' };
    })(),
    { close: () => undefined }
  ) as unknown as ReturnType<typeof query>;

beforeEach(() => {
  queryMock.mockReset();
  queryMock.mockImplementation(succeedingSession);
  runMock.mockReset();
  runMock.mockResolvedValue({ completionSignal: undefined, iterations: [], stdout: '', commits: [], branch: 'main' });
});

const namesOf = (harnesses: ReadonlyArray<{ readonly name: string }>) => harnesses.map((harness) => harness.name);

const withHarnesses = (entries: Record<string, unknown>) =>
  ConfiguredHarnessesLive.pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(entries))),
    Layer.provide(Layer.mergeAll(Layer.succeed(RepositoryRoot, '/repo'), NodePath.layer, NodeFileSystem.layer))
  );

const take = (count: number, entries: Record<string, unknown>) =>
  namesOf(
    Effect.runSync(
      HarnessSelector.pipe(
        Effect.flatMap((selector) => Effect.replicateEffect(selector.select, count)),
        Effect.provide(withHarnesses(entries))
      )
    )
  );

test('HarnessSelector.select always returns the only configured harness', () => {
  expect(take(3, { harnesses: [{ name: 'Codex' }] })).toEqual(['Codex', 'Codex', 'Codex']);
});

test('HarnessSelector.select round-robins harnesses that omit priority', () => {
  expect(take(6, { harnesses: [{ name: 'Codex' }, { name: 'Cursor' }] })).toEqual([
    'Codex',
    'Cursor',
    'Codex',
    'Cursor',
    'Codex',
    'Cursor',
  ]);
  expect(take(6, { harnesses: [{ name: 'Codex' }, { name: 'Cursor' }, { name: 'Claude' }] })).toEqual([
    'Codex',
    'Cursor',
    'Claude',
    'Codex',
    'Cursor',
    'Claude',
  ]);
});

test('HarnessSelector.select follows the weighted priority cycle', () => {
  expect(
    take(6, {
      harnesses: [
        { name: 'Codex', priority: 2 },
        { name: 'Cursor', priority: 1 },
      ],
    })
  ).toEqual(['Codex', 'Codex', 'Cursor', 'Codex', 'Codex', 'Cursor']);
  expect(
    take(10, {
      harnesses: [
        { name: 'Codex', priority: 40 },
        { name: 'Cursor', priority: 30 },
        { name: 'Claude', priority: 20 },
        { name: 'OpenCode', priority: 10 },
      ],
    })
  ).toEqual(['Codex', 'Codex', 'Cursor', 'Claude', 'OpenCode', 'Codex', 'Cursor', 'Claude', 'Codex', 'Cursor']);
});

test('HarnessSelector.select uses Claude alone when harnesses are absent', () => {
  expect(take(3, {})).toEqual(['Claude', 'Claude', 'Claude']);
});

// Runs the first selected Harness in a new Repository Root, with a `claude` on PATH,
// and tells which of the Agent SDK and Sandcastle ran the Agent.
const runFirst = (entries: Record<string, unknown>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'rippls-selector-' });
        yield* fs.writeFileString(`${root}/claude`, '#!/bin/sh\n');
        yield* fs.chmod(`${root}/claude`, 0o755);
        vi.stubEnv('PATH', root);
        const harness = yield* HarnessSelector.pipe(
          Effect.flatMap((selector) => selector.select),
          Effect.provide(
            ConfiguredHarnessesLive.pipe(
              Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(entries))),
              Layer.provide(Layer.mergeAll(Layer.succeed(RepositoryRoot, root), NodePath.layer, NodeFileSystem.layer))
            )
          )
        );
        yield* harness.run('do the work', { label: 'ticket-1', cwd: root });
        return {
          name: harness.name,
          agentSdk: queryMock.mock.calls.map(([call]) => call.options?.pathToClaudeCodeExecutable),
          sandcastle: runMock.mock.calls.length,
          root,
        };
      })
    ).pipe(Effect.provide(NodeFileSystem.layer), Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))
  );

test('HarnessSelector runs Claude on the Agent SDK with no config, with the `claude` on PATH', async () => {
  const ran = await runFirst({});

  expect(ran).toEqual({ name: 'Claude', agentSdk: [`${ran.root}/claude`], sandcastle: 0, root: ran.root });
});

test('HarnessSelector runs Claude through Sandcastle when its entry says `via: sandcastle`', async () => {
  const ran = await runFirst({ harnesses: [{ name: 'Claude', via: 'sandcastle' }] });

  expect(ran).toEqual({ name: 'Claude', agentSdk: [], sandcastle: 1, root: ran.root });
});

test('HarnessSelector runs Claude on the Agent SDK with the configured executable', async () => {
  const ran = await runFirst({ harnesses: [{ name: 'Claude', executable: '/opt/claude/bin/claude' }] });

  expect(ran.agentSdk).toEqual(['/opt/claude/bin/claude']);
});

const configErrorOf = (entries: Record<string, unknown>) =>
  Effect.runSync(
    HarnessSelector.pipe(
      Effect.provide(withHarnesses(entries)),
      Effect.flip,
      Effect.map((error) => String(error))
    )
  );

test('a Harness other than Claude on the Agent SDK is a config error', () => {
  expect(configErrorOf({ harnesses: [{ name: 'Codex', via: 'agent-sdk' }] })).toContain(
    'Only Claude runs on the Agent SDK; Codex runs through Sandcastle'
  );
});

test('model, effort, and executable on a Harness through Sandcastle are config errors', () => {
  const error = configErrorOf({
    harnesses: [{ name: 'Claude', via: 'sandcastle', model: 'opus', effort: 'low', executable: '/bin/claude' }],
  });

  expect(error).toContain('"model" applies only to Claude on the Agent SDK');
  expect(error).toContain('"effort" applies only to Claude on the Agent SDK');
  expect(error).toContain('"executable" applies only to Claude on the Agent SDK');
  expect(configErrorOf({ harnesses: [{ name: 'Cursor', model: 'opus' }] })).toContain(
    '"model" applies only to Claude on the Agent SDK'
  );
});

test('HarnessSelector.select gives each entry its own slot, so Claude runs both on the Agent SDK and through Sandcastle', () => {
  const models = Effect.runSync(
    HarnessSelector.pipe(
      Effect.flatMap((selector) => Effect.replicateEffect(selector.select, 3)),
      Effect.provide(
        withHarnesses({
          harnesses: [
            { name: 'Claude', priority: 2, model: 'opus' },
            { name: 'Claude', via: 'sandcastle', priority: 1 },
          ],
        })
      )
    )
  ).map((harness) => harness.model);

  expect(models).toEqual(['opus', 'opus', 'claude-opus-4-8']);
});

const hourlyAtTen = {
  freq: 'HOURLY',
  dtstart: '2026-01-01T00:00:00.000Z',
  byhour: [10],
};

const takeAt = (count: number, entries: Record<string, unknown>, time: number) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(time);
      return yield* HarnessSelector.pipe(Effect.flatMap((selector) => Effect.replicateEffect(selector.select, count)));
    }).pipe(Effect.provide(Layer.mergeAll(withHarnesses(entries), TestClock.layer())))
  ).then(namesOf);

test('HarnessSelector.select uses scheduled harnesses while the current time is in range', async () => {
  const entries = {
    harnesses: [{ name: 'Codex' }],
    schedule: [{ harnesses: [{ name: 'Cursor' }], rrule: hourlyAtTen }],
  };

  expect(await takeAt(2, entries, Date.UTC(2026, 0, 1, 10, 30))).toEqual(['Cursor', 'Cursor']);
  expect(await takeAt(2, entries, Date.UTC(2026, 0, 1, 11, 0))).toEqual(['Codex', 'Codex']);
});

test('HarnessSelector.select uses a daily from/to rule in the named time zone', async () => {
  const entries = {
    harnesses: [{ name: 'Codex' }],
    schedule: [
      {
        harnesses: [{ name: 'Cursor' }],
        rule: { freq: 'DAILY', from: '18:00', to: '09:00', tzid: 'Europe/Sofia' },
      },
    ],
  };

  expect(await takeAt(1, entries, Date.parse('2026-09-07T16:45:00.000Z'))).toEqual(['Cursor']);
  expect(await takeAt(1, entries, Date.parse('2026-09-07T14:30:00.000Z'))).toEqual(['Codex']);
  expect(await takeAt(1, entries, Date.parse('2026-09-08T05:30:00.000Z'))).toEqual(['Cursor']);
  expect(await takeAt(1, entries, Date.parse('2026-09-08T06:00:00.000Z'))).toEqual(['Codex']);
});

test('HarnessSelector.select uses a same-day from/to rule in the named time zone', async () => {
  const entries = {
    harnesses: [{ name: 'Codex' }],
    schedule: [
      {
        harnesses: [{ name: 'Cursor' }],
        rule: { freq: 'DAILY', from: '14:00', to: '19:00', tzid: 'Europe/Sofia' },
      },
    ],
  };

  expect(await takeAt(1, entries, Date.parse('2026-09-07T11:00:00.000Z'))).toEqual(['Cursor']);
  expect(await takeAt(1, entries, Date.parse('2026-09-07T13:30:00.000Z'))).toEqual(['Cursor']);
  expect(await takeAt(1, entries, Date.parse('2026-09-07T16:00:00.000Z'))).toEqual(['Codex']);
  expect(await takeAt(1, entries, Date.parse('2026-09-07T10:59:00.000Z'))).toEqual(['Codex']);
});

test('HarnessSelector.select uses daily byhour islands only during those hours', async () => {
  const entries = {
    harnesses: [{ name: 'Codex' }],
    schedule: [
      {
        harnesses: [{ name: 'Cursor' }],
        rrule: {
          freq: 'DAILY',
          dtstart: '2026-01-01T00:00:00.000Z',
          byhour: [0, 1, 2, 3, 4, 5, 6, 7, 8],
        },
      },
    ],
  };

  expect(await takeAt(1, entries, Date.UTC(2026, 0, 1, 8, 30))).toEqual(['Cursor']);
  expect(await takeAt(1, entries, Date.UTC(2026, 0, 1, 9, 0))).toEqual(['Codex']);
});

test('HarnessSelector.select uses the first scheduled island that covers the current time', async () => {
  expect(
    await takeAt(
      1,
      {
        harnesses: [{ name: 'Codex' }],
        schedule: [
          { harnesses: [{ name: 'Cursor' }], rrule: hourlyAtTen },
          {
            harnesses: [{ name: 'Claude' }],
            rrule: { freq: 'HOURLY', dtstart: '2026-01-01T00:00:00.000Z', byhour: [10, 11] },
          },
        ],
      },
      Date.UTC(2026, 0, 1, 10, 15)
    )
  ).toEqual(['Cursor']);
});
