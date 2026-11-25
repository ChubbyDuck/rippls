import { Clock, DateTime, Effect, FileSystem, Layer, Path } from 'effect';

import { type ConfiguredHarness, EngineConfig, engineConfig, viaOf } from '~/Core/Shared/Domain/EngineConfig';
import { RepositoryRoot } from '~/Core/Shared/Domain/RepositoryRoot';
import type { Harness } from '~/Core/Shared/Ports/Harness';
import { HarnessSelector } from '~/Core/Shared/Ports/HarnessSelector';

import { agentSdkHarness } from './agentSdk';
import { recurrenceCovers } from './recurrence';
import { registeredHarnessesOf } from './registered';

export const EngineConfigLive = Layer.effect(EngineConfig, engineConfig);

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

const isWeighted = (
  harnesses: readonly ConfiguredHarness[]
): harnesses is readonly (ConfiguredHarness & { readonly priority: NonNullable<ConfiguredHarness['priority']> })[] =>
  harnesses.length > 0 && harnesses.every((harness) => harness.priority !== undefined);

// The rotation of the entries, each one a slot of its own, so two entries of one
// Harness, such as Claude on the Agent SDK and Claude through Sandcastle, both run.
const buildSchedule = (
  harnesses: readonly ConfiguredHarness[],
  resolve: (harness: ConfiguredHarness) => Harness
): Harness[] => {
  if (!isWeighted(harnesses)) {
    return harnesses.map(resolve);
  }

  const entries = harnesses.map((_, index) => index);
  const weights = harnesses.map((harness) => Number(harness.priority));

  const leader = entries.reduce((a, b) => (weights[a]! >= weights[b]! ? a : b));

  if (entries.some((entry) => entry !== leader && weights[entry] === weights[leader])) {
    throw new Error('Strict leadership requires a unique highest weight');
  }

  const divisor = weights.reduce(gcd);
  const quota = weights.map((weight) => weight / divisor);
  const used = entries.map(() => 0);
  const length = quota.reduce((sum, count) => sum + count, 0);
  const schedule: number[] = [];

  for (let step = 1; step <= length; step++) {
    const eligible = entries.filter(
      (entry) => used[entry]! < quota[entry]! && (entry === leader || used[entry]! + 1 < used[leader]!)
    );

    const deficit = (entry: number) => step * quota[entry]! - used[entry]! * length;

    const selected = eligible.reduce((best, entry) => (deficit(entry) > deficit(best) ? entry : best));

    schedule.push(selected);
    used[selected]!++;
  }

  return schedule.map((entry) => resolve(harnesses[entry]!));
};

const makeRotation = (harnesses: readonly ConfiguredHarness[], resolve: (harness: ConfiguredHarness) => Harness) => {
  const items = buildSchedule(harnesses, resolve);
  let next = 0;
  return {
    next: () => items[next++ % items.length] ?? items[0]!,
  };
};

export const HarnessSelectorLive = Layer.effect(
  HarnessSelector,
  Effect.gen(function* () {
    const config = yield* EngineConfig;
    const repositoryRoot = yield* RepositoryRoot;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const registered = registeredHarnessesOf(repositoryRoot, path, fs);
    // Claude runs on the Agent SDK unless its entry selects Sandcastle (see ADR-0007).
    const resolve = (harness: ConfiguredHarness): Harness =>
      viaOf(harness) === 'agent-sdk' ? agentSdkHarness(harness, repositoryRoot, path, fs) : registered[harness.name];
    const fallback = makeRotation(config.harnesses, resolve);
    const islands = (config.schedule ?? []).map((island) => ({
      rrule: island.rrule,
      rotation: makeRotation(island.harnesses, resolve),
    }));
    return {
      select: Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const at = DateTime.toDateUtc(DateTime.makeUnsafe(now));
          const active = islands.find((island) => recurrenceCovers(island.rrule, at));
          return (active?.rotation ?? fallback).next();
        })
      ),
    };
  })
);

export const ConfiguredHarnessesLive = HarnessSelectorLive.pipe(Layer.provideMerge(EngineConfigLive));
