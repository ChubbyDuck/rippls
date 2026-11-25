import { Schema } from 'effect';

import { fallbackHitl, Hitl } from './properties/Hitl';
import { hitlByMarker, Marker } from './properties/Marker';
import { Project } from './properties/Project';
import { TicketId } from './properties/TicketId';
import { defaultTicketKind, hitlImpliedBy, TicketKind } from './properties/TicketKind';
import { Title } from './properties/Title';

export class Ticket extends Schema.Class<Ticket>('Ticket')({
  id: TicketId,
  title: Title,
  project: Schema.optional(Project),
  kind: TicketKind,
  hitl: Hitl,
  blockedBy: Schema.Array(TicketId),
  body: Schema.String,
  /**
   * The ticket's name in its Source, which the Classifier reads: for a folder
   * ticket, its path below the tickets folder. Its identity unless the Source gives one.
   */
  name: Schema.NonEmptyString,
  /**
   * The full text its Source read, which the Classifier judges: for a folder
   * ticket, the whole file, front matter included. Its body unless the Source gives one.
   */
  text: Schema.String,
  /** Whether its Source sees the ticket as done: in `done/`, or completed on Linear. */
  doneInSource: Schema.Boolean,
  /**
   * Whether its Source sees the ticket as claimed, by an Engine or a person: in a
   * started state on Linear. A Claim in the Ledger is another fact.
   */
  claimedInSource: Schema.Boolean,
}) {
  /** A Ticket from what a Source read, with the standard fallbacks unless others are given. */
  static create(hints: unknown, fallbacks: TicketFallbacks = standardFallbacks): Ticket {
    return ticketFromHints(Schema.decodeUnknownSync(TicketHints)(hints), fallbacks);
  }

  get label(): string {
    return `Ticket ${this.id} -- ${this.kind}`;
  }
}

/**
 * What a Source read from a ticket. A Ticket needs only its identity, Title, and
 * body; everything else is a hint with a fallback. Its name falls back to its
 * identity, and its text to its body. A Source derives the Title from
 * what it has, so it is always present.
 */
export const TicketHints = Schema.Struct({
  id: TicketId,
  title: Title,
  body: Schema.String,
  name: Schema.optional(Schema.NonEmptyString),
  text: Schema.optional(Schema.String),
  project: Schema.optional(Project),
  blockedBy: Schema.optional(Schema.Array(TicketId)),
  kind: Schema.optional(TicketKind),
  hitl: Schema.optional(Hitl),
  marker: Schema.optional(Marker),
  doneInSource: Schema.optional(Schema.Boolean),
  claimedInSource: Schema.optional(Schema.Boolean),
});

export type TicketHints = typeof TicketHints.Type;

/**
 * What a Ticket gets for a hint it does not state: the default Ticket Kind from
 * config, and the HITL fallback.
 */
export type TicketFallbacks = {
  readonly kind: TicketKind;
  readonly hitl: Hitl;
};

/** The default Ticket Kind is `implementation`; a ticket that does not say it is ready is HITL yes. */
export const standardFallbacks: TicketFallbacks = { kind: defaultTicketKind, hitl: fallbackHitl };

/**
 * The HITL of a ticket: the first of a stated HITL, the HITL its Marker implies, and
 * the HITL its stated Ticket Kind implies; otherwise the fallback. A Ticket Kind that
 * comes from the fallback implies nothing.
 */
export const hitlFromHints = (hints: TicketHints, fallback: Hitl): Hitl =>
  hints.hitl ??
  (hints.marker === undefined ? undefined : hitlByMarker[hints.marker]) ??
  (hints.kind === undefined ? undefined : hitlImpliedBy(hints.kind)) ??
  fallback;

export const ticketFromHints = (hints: TicketHints, fallbacks: TicketFallbacks): Ticket =>
  Ticket.make({
    id: hints.id,
    title: hints.title,
    project: hints.project,
    kind: hints.kind ?? fallbacks.kind,
    hitl: hitlFromHints(hints, fallbacks.hitl),
    blockedBy: hints.blockedBy ?? [],
    body: hints.body,
    name: hints.name ?? hints.id,
    text: hints.text ?? hints.body,
    doneInSource: hints.doneInSource ?? false,
    claimedInSource: hints.claimedInSource ?? false,
  });
