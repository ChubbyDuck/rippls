import { createHash } from 'node:crypto';
import { type Options, query, type SDKMessage, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect';

import {
  type AgentEffort,
  type ClassifierConfig,
  classifierConfig,
  engineConfig,
} from '~/Core/Shared/Domain/EngineConfig';
import { RepositoryRoot } from '~/Core/Shared/Domain/RepositoryRoot';
import { Classification } from '~/Core/Tickets/Domain/Entities/Classification/entity';
import { ClassifierError } from '~/Core/Tickets/Domain/Exceptions/ClassifierError';
import { Classifier, type ClassifierAnswer, type ClassifierTicket } from '~/Core/Tickets/Ports/Classifier';
import { agentEnvironmentOf, claudeExecutableOf } from '~/Infrastructure/Shared/HarnessSelector/agentSdk';

/** The structured answer of the Classifier: one Classification per open ticket sent. */
export const classificationSchema = {
  type: 'object',
  properties: {
    tickets: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ticket: { type: 'string', description: 'The name of the ticket, exactly as given.' },
          classification: { type: 'string', enum: ['ready', 'hitl', 'blocked'] },
          reason: { type: 'string', description: 'One short line: why this classification.' },
        },
        required: ['ticket', 'classification', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['tickets'],
  additionalProperties: false,
} as const;

/** The instructions of the Classifier, carried over from the selector of the ticket loop. */
export const classifierSystemPrompt = `You sort the tickets of a queue for an unattended coding run. The run takes one ticket at a time, in a session that no person watches: no one answers a question, makes a decision, or does manual work during it. Before each ticket, you say which of the open tickets given to you the run can take now.

Give every ticket given to you exactly one classification:
- "hitl": the ticket needs a person during its work (human in the loop). Signs: it is marked HITL or human-in-the-loop; its type is a conversation, grilling, interview, or prototype for a person to react to; it asks the user to decide, choose, review, or answer; it holds manual work only a person can do (sign up for a service, create credentials or access, pay, act in a UI the agent cannot reach); its status says it waits for a person. A ticket marked AFK or ready-for-agent is not hitl unless its text clearly needs a person anyway. An open question the agent can settle on its own (it says so, or a reasonable default exists) is not hitl.
- "blocked": a ticket that it names as a blocker is not done. A blocker is named by number, id, title, slug, or link, under a heading or field such as "Blocked by" or "blockedBy". It is done only when it matches a done ticket: prefer one in the same folder, since numbers repeat across folders. A blocker that matches no done ticket is not done. "None", an empty list, or no blocker at all is not blocked. Tickets that it blocks ("Blocks") do not matter.
- "ready": neither of the above.

When a ticket is both hitl and blocked, give "hitl". Judge from the text alone: do not plan or do the work. Keep each reason to one short line that names the evidence (the marker, or the blocker that is not done).`;

/** What decides the Classifier's judgement: its model, its effort, its prompt, and its schema. */
export interface ClassifierJudge {
  readonly model: string;
  readonly effort: AgentEffort;
  readonly systemPrompt: string;
  readonly schema: object;
}

/**
 * The fingerprint of a Classifier: the hash of its model, its effort, its prompt,
 * and its schema, so a Classification it gave holds only while none of them changes.
 */
export const classifierFingerprintOf = ({ model, effort, systemPrompt, schema }: ClassifierJudge): string =>
  createHash('sha256')
    .update([model, effort, systemPrompt, JSON.stringify(schema)].join('\n'))
    .digest('hex');

/** The user message of a classification: the open tickets in full, in processing order, and the done ones by name. */
export const classificationPromptOf = (open: readonly ClassifierTicket[], done: readonly string[]): string => {
  const tickets = open.map((ticket) => `<ticket name="${ticket.name}">\n${ticket.text.trimEnd()}\n</ticket>`).join('\n\n');
  const doneList = done.length === 0 ? '(none)' : done.map((name) => `- ${name}`).join('\n');
  return `Open tickets to judge, in the order the run takes them:

${tickets}

Done tickets:
${doneList}

Give one classification for each of the ${open.length} tickets above.`;
}

const ClassifierOutput = Schema.Struct({
  tickets: Schema.Array(
    Schema.Struct({
      ticket: Schema.String,
      classification: Classification,
      reason: Schema.String,
    })
  ),
});

/**
 * The Classifications of a structured answer, one per ticket sent, in the order
 * sent. An answer outside the schema, an unknown Classification among them, is an
 * error, as is a missing, unknown, or repeated ticket.
 */
export const readClassifierAnswer = (
  output: unknown,
  sent: readonly string[]
): Effect.Effect<readonly ClassifierAnswer[], ClassifierError> =>
  Schema.decodeUnknownEffect(ClassifierOutput)(output).pipe(
    Effect.mapError(
      (cause) => new ClassifierError({ reason: `it gave an answer outside its schema: ${cause.message}`, cause })
    ),
    Effect.flatMap(({ tickets }) => {
      const expected = new Set(sent);
      const byName = new Map<string, ClassifierAnswer>();
      for (const { ticket, classification, reason } of tickets) {
        if (!expected.has(ticket)) {
          return Effect.fail(new ClassifierError({ reason: `it classified a ticket that was not sent, ${ticket}` }));
        }
        if (byName.has(ticket)) {
          return Effect.fail(new ClassifierError({ reason: `it classified ${ticket} more than once` }));
        }
        byName.set(ticket, { name: ticket, classification, reason: reason.trim() });
      }
      const missing = sent.filter((name) => !byName.has(name));
      return missing.length === 0
        ? Effect.succeed(sent.map((name) => byName.get(name)!))
        : Effect.fail(new ClassifierError({ reason: `it gave no Classification for ${missing.join(', ')}` }));
    })
  );

/** What one classification gives the options of the Agent SDK. */
export interface ClassifierRun extends ClassifierConfig {
  readonly executable: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/**
 * The options of a classification session: the configured model and effort, the
 * Classifier's instructions as its system prompt, no tools, no setting sources, a
 * session that is not saved, and a structured answer against the fixed schema.
 * The executable and the environment follow the rules of the Claude Harness on
 * the Agent SDK.
 */
export const classifierOptionsOf = ({ executable, cwd, env, model, effort }: ClassifierRun): Options => ({
  pathToClaudeCodeExecutable: executable,
  cwd,
  env: agentEnvironmentOf(env),
  model,
  effort,
  systemPrompt: classifierSystemPrompt,
  tools: [],
  settingSources: [],
  persistSession: false,
  outputFormat: { type: 'json_schema', schema: classificationSchema },
});

const isResult = (message: SDKMessage): message is SDKResultMessage => message.type === 'result';

// Why a session that ended gave no answer: its result, with the errors it names.
const failedResultReason = (result: Option.Option<SDKResultMessage>): string => {
  if (Option.isNone(result)) {
    return 'its session ended with no result';
  }
  if (result.value.subtype === 'success') {
    return `its session ended with an error: ${result.value.result}`;
  }
  const { subtype, errors } = result.value;
  return `its session ended with ${subtype}${errors.length === 0 ? '' : `: ${errors.join('; ')}`}`;
};

/**
 * The Classifier on the Agent SDK, whatever Harness does the work (see ADR-0006).
 * Each classification starts a session of the `claude` executable in the
 * Repository Root, the one the Claude Harness entry names or else the first on
 * PATH, and reads its structured answer. A session that fails or ends without an
 * answer, and an answer that is not exactly one known Classification per ticket
 * sent, fail the classification.
 */
export const ClassifierAgentSdkLive = Layer.effect(
  Classifier,
  Effect.gen(function* () {
    const { model, effort } = yield* classifierConfig;
    const { harnesses } = yield* engineConfig;
    const repositoryRoot = yield* RepositoryRoot;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const configuredExecutable = harnesses.find((harness) => harness.name === 'Claude')?.executable;
    return {
      fingerprint: classifierFingerprintOf({
        model,
        effort,
        systemPrompt: classifierSystemPrompt,
        schema: classificationSchema,
      }),
      classify: (open, done) =>
        Effect.gen(function* () {
          const executable = yield* claudeExecutableOf(configuredExecutable, process.env, fs, path);
          if (Option.isNone(executable)) {
            return yield* new ClassifierError({
              reason: 'no `claude` executable is on PATH: install Claude Code, or set `executable` on the Claude Harness entry',
            });
          }
          // The stream iterates the Query itself, so that ending it, an interrupt
          // included, closes the Query and stops its session.
          const session = query({
            prompt: classificationPromptOf(open, done),
            options: classifierOptionsOf({ executable: executable.value, cwd: repositoryRoot, env: process.env, model, effort }),
          });
          const result = yield* Stream.fromAsyncIterable(
            { [Symbol.asyncIterator]: () => session },
            (cause) => new ClassifierError({ reason: `its session failed: ${String(cause)}`, cause })
          ).pipe(Stream.filter(isResult), Stream.runLast);
          if (Option.isNone(result) || result.value.subtype !== 'success' || result.value.is_error) {
            return yield* new ClassifierError({ reason: failedResultReason(result) });
          }
          return yield* readClassifierAnswer(
            result.value.structured_output,
            open.map((ticket) => ticket.name)
          );
        }),
    };
  })
);
