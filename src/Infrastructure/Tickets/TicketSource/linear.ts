import { Config, Console, Effect, Layer, Option, Result } from 'effect';

import { defaultKindConfig } from '~/Core/Shared/Domain/EngineConfig';
import type { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import type { TicketKind } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketKind';
import type { UnreadableTicket } from '~/Core/Tickets/Domain/Entities/UnreadableTicket/entity';
import { parseTicketId, type TicketId } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketId';
import type { TicketEvent } from '~/Core/Tickets/Domain/Events/TicketEvent';
import { TicketEventNotReported } from '~/Core/Tickets/Domain/Exceptions/TicketEventNotReported';
import { TicketNotFound } from '~/Core/Tickets/Domain/Exceptions/TicketNotFound';
import { matchesQuery, type TicketQuery } from '~/Core/Tickets/Domain/Queries/TicketQuery';
import { LinearApi, type LinearIssue, type LinearMetadata } from '~/Core/Tickets/Ports/LinearApi';
import { type AfterMerge, TicketSource } from '~/Core/Tickets/Ports/TicketSource';
import type { Worktree } from '~/Core/Tickets/Ports/WorktreeManager';

import {
  claimWrites,
  doneWrites,
  escalateWrites,
  issueToTicket,
  NEEDS_HUMAN_LABEL,
  needsHumanLabelId,
  readIssue,
  type LinearWrite,
  releaseWrites,
  retryWrites,
} from '~/Infrastructure/Tickets/LinearApi/codec';

// The read of every ticket in scope returns the unstarted Issues, which are offered
// for processing, and the started ones, which read as claimed on Linear: the Engine
// takes one only to replace a Stale Claim it holds on it. A read by identity finds
// an Issue in any state: a started one, so the Engine can complete the Issue it
// claimed, a completed one, which reads as done, and one in a backlog, triage, or
// canceled state, which reads as not done, so a blocker in any state resolves.
const OFFERED_STATE_TYPES: ReadonlySet<string> = new Set(['unstarted']);
const SCOPE_STATE_TYPES: ReadonlySet<string> = new Set([...OFFERED_STATE_TYPES, 'started']);

// Rippls holds an Issue on Linear when the Issue is in a started state and assigned
// to the API-key user: that is what a report of claimed leaves.
const isHeld = (issue: LinearIssue, metadata: LinearMetadata): boolean =>
  issue.state.type === 'started' && issue.assigneeId === metadata.viewer.id;

const isNoOp = (write: LinearWrite, issue: LinearIssue): boolean => {
  switch (write.op) {
    case 'setAssignee':
      return issue.assigneeId === write.assigneeId;
    case 'setState':
      return issue.state.id === write.stateId;
    case 'setLabels': {
      const present = new Set(issue.labels.map((label) => label.id));
      return (
        write.addedLabelIds.every((id) => present.has(id)) && write.removedLabelIds.every((id) => !present.has(id))
      );
    }
  }
};

const toTickets = (issues: readonly LinearIssue[], defaultKind: TicketKind, query: TicketQuery): readonly Ticket[] => {
  const dated = issues.flatMap((issue) =>
    Option.match(issueToTicket(issue, defaultKind), {
      onNone: () => [],
      onSome: (ticket) => (matchesQuery(query)(ticket) ? [{ ticket, createdAt: issue.createdAt }] : []),
    })
  );
  return dated
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
    .map((entry) => entry.ticket);
};

export const TicketSourceLinearLive = Layer.effect(
  TicketSource,
  Effect.gen(function* () {
    const api = yield* LinearApi;
    const teamId = yield* Config.nonEmptyString('teamId');
    const defaultKind = yield* defaultKindConfig;

    const pull = (query: TicketQuery) =>
      Effect.gen(function* () {
        if (query.id !== undefined) {
          const issue = yield* api.issue(parseTicketId(query.id).native);
          return toTickets([issue], defaultKind, query);
        }
        const issues = yield* api.issues(teamId);
        return toTickets(
          issues.filter((issue) => SCOPE_STATE_TYPES.has(issue.state.type)),
          defaultKind,
          query
        );
      });

    const getOneBy = (query: TicketQuery): Effect.Effect<Ticket, TicketNotFound> =>
      pull(query).pipe(
        Effect.map((tickets) => tickets[0]),
        Effect.filterOrFail((ticket): ticket is Ticket => ticket !== undefined, () => new TicketNotFound()),
        Effect.catchCause(() => Effect.fail(new TicketNotFound()))
      );

    const getManyBy = (query: TicketQuery): Effect.Effect<readonly Ticket[]> =>
      pull(query).pipe(Effect.catchCause(() => Effect.succeed<readonly Ticket[]>([])));

    // Whether Rippls holds an Issue. When the API-key user cannot be read, no Issue
    // is known to be held, and the offered Issues are still reported.
    const heldIssues: Effect.Effect<(issue: LinearIssue) => boolean> = api.metadata(teamId).pipe(
      Effect.map((metadata) => (issue: LinearIssue) => isHeld(issue, metadata)),
      Effect.catchCause(() => Effect.succeed(() => false))
    );

    // The Issues that cannot be read as tickets, by creation time, oldest first:
    // those offered for processing, and those that Rippls holds. A started Issue of
    // anyone else, or of no one, is a person's work in progress, not a ticket of
    // Rippls.
    const getUnreadable: Effect.Effect<readonly UnreadableTicket[]> = Effect.all([api.issues(teamId), heldIssues]).pipe(
      Effect.map(([issues, held]) =>
        issues
          .filter((issue) => OFFERED_STATE_TYPES.has(issue.state.type) || held(issue))
          .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
          .flatMap((issue) => {
            const read = readIssue(issue, defaultKind);
            return Result.isFailure(read) ? [read.failure] : [];
          })
      ),
      Effect.catchCause(() => Effect.succeed<readonly UnreadableTicket[]>([]))
    );

    const applyWrite = (write: LinearWrite) => {
      switch (write.op) {
        case 'setAssignee':
          return api.setAssignee(write.issueId, write.assigneeId);
        case 'setState':
          return api.setState(write.issueId, write.stateId);
        case 'setLabels':
          return api.setLabels(write.issueId, write.addedLabelIds, write.removedLabelIds);
      }
    };

    const applyNeeded = (issueId: string, writes: readonly LinearWrite[]) =>
      writes.length === 0
        ? Effect.void
        : api.issue(issueId).pipe(
            Effect.map((current) => writes.filter((write) => !isNoOp(write, current))),
            Effect.flatMap((needed) => Effect.forEach(needed, applyWrite, { discard: true }))
          );

    // Only an Issue offered for processing can be claimed. Since the Engine read it,
    // it may have left its unstarted state: a started Issue is already claimed on
    // Linear, perhaps by an Engine on another machine, or still holds the Claim of a
    // stopped Engine whose release failed, and an Issue in another state is not
    // offered.
    const ensureOffered = (issueId: string) =>
      api.issue(issueId).pipe(
        Effect.filterOrFail(
          (current) => OFFERED_STATE_TYPES.has(current.state.type),
          () => 'The Issue is no longer in an unstarted state'
        )
      );

    // A release writes only to an Issue that Rippls still holds. An Issue that a
    // person has taken, or moved to another state, keeps its assignee and its state,
    // so a release, such as that of a Stale Claim, never takes an Issue from a
    // person and never reopens a canceled or completed Issue.
    const releaseIfHeld = (issueId: string, metadata: LinearMetadata) =>
      api.issue(issueId).pipe(
        Effect.flatMap((current) =>
          isHeld(current, metadata) ? applyNeeded(issueId, releaseWrites(issueId, metadata)) : Effect.void
        )
      );

    // The completion writes only to an Issue that Rippls still holds, as a release
    // does: an Issue already completed, or one that a person has taken, is left as
    // it is, so the report can run again.
    const completeIfHeld = (issueId: string, metadata: LinearMetadata) =>
      api.issue(issueId).pipe(
        Effect.flatMap((current) =>
          isHeld(current, metadata) ? applyNeeded(issueId, doneWrites(issueId, metadata)) : Effect.void
        )
      );

    // A Claim on Linear is confirmed by reading the Issue back: another user or
    // workspace may have taken it in between, and then the report fails.
    const confirmClaim = (issueId: string, metadata: LinearMetadata) =>
      api.issue(issueId).pipe(
        Effect.filterOrFail(
          (confirmed) => isHeld(confirmed, metadata),
          () => 'The Issue is not assigned to the API-key user in a started state'
        )
      );

    const report = (
      ticket: TicketId,
      event: TicketEvent
    ): Effect.Effect<void, TicketEventNotReported> =>
      Effect.gen(function* () {
        const metadata = yield* api.metadata(teamId);
        const issueId = parseTicketId(ticket).native;
        switch (event) {
          case 'claimed':
            yield* ensureOffered(issueId);
            yield* applyNeeded(issueId, claimWrites(issueId, metadata));
            yield* confirmClaim(issueId, metadata);
            return;
          case 'released':
            yield* releaseIfHeld(issueId, metadata);
            return;
          case 'escalated':
            // The Ledger holds the escalation, so a team without the label only
            // loses the sign of it on Linear.
            if (needsHumanLabelId(metadata) === undefined) {
              yield* Console.warn(
                `The Linear team has no ${NEEDS_HUMAN_LABEL} label, so the escalation of ticket ${ticket} shows only in the Ledger`
              );
            }
            yield* applyNeeded(issueId, escalateWrites(issueId, metadata));
            return;
          case 'retried':
            yield* applyNeeded(issueId, retryWrites(issueId, metadata));
            return;
          case 'done':
            yield* completeIfHeld(issueId, metadata);
            return;
        }
      }).pipe(Effect.mapError(() => new TicketEventNotReported({ ticketId: ticket, event })));

    // Done on Linear is a workflow state, so nothing of it lands with the work. The
    // report writes nothing, and the Issue moves to a completed state only after a
    // merge that succeeds, so a failed merge leaves it as it is. When that move
    // fails, the Engine reports done again, which completes the Issue.
    const reportDone = (ticket: TicketId, _worktree: Worktree): Effect.Effect<AfterMerge, TicketEventNotReported> =>
      Effect.succeed(
        api.metadata(teamId).pipe(
          Effect.flatMap((metadata) => {
            const issueId = parseTicketId(ticket).native;
            return applyNeeded(issueId, doneWrites(issueId, metadata));
          }),
          Effect.mapError(() => new TicketEventNotReported({ ticketId: ticket, event: 'done' }))
        )
      );

    // An Issue is no file.
    const locate = () => Effect.succeedNone;

    return { getOneBy, getManyBy, getUnreadable, report, reportDone, locate };
  })
);
