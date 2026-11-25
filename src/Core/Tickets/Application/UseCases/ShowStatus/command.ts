import type { Project } from '~/Core/Tickets/Domain/Entities/Ticket/properties/Project';

export type ShowStatusCommand = {
  readonly project?: Project;
  // Whether the Source is classified, so its tickets show the Classifications the
  // Ledger holds.
  readonly classify?: boolean;
};
