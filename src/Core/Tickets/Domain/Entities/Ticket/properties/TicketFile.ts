/**
 * Where a Source keeps a ticket as a file: the file, and the path in the `done/` of
 * its folder that the file moves to once the ticket is done. Both are absolute.
 */
export type TicketFile = {
  readonly path: string;
  readonly donePath: string;
};
