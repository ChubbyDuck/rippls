import type { Ticket } from '~/Core/Tickets/Domain/Entities/Ticket/entity';
import type { TicketFile } from '~/Core/Tickets/Domain/Entities/Ticket/properties/TicketFile';

/** What the Engine arranged for the session of a ticket, which a prompt template can refer to. */
export type PromptFacts = {
  /** The ticket's file, for a Source that keeps tickets in files. */
  readonly file?: TicketFile;
  /** The commit HEAD named in the Workspace before the session, unless it named none yet. */
  readonly baseCommit?: string;
  /** The absolute path of the run's Run Log. */
  readonly runLog: string;
  /** Whether the run tells the session to skip verify and the end-to-end run. */
  readonly skipVerify: boolean;
};

/** The verify instruction of a run that verifies: the completion gate, without the end-to-end suite. */
export const verifyInstruction =
  "Verify: run the checks the repository's completion gate requires, as its AGENTS.md or CLAUDE.md states them " +
  '(at least typecheck, lint, and unit tests; integration suites where the change calls for them). ' +
  'Verify leaves out the end-to-end (e2e) suite: it runs once, in step 5, after the review fixes.';

/** The verify instruction of a run with `--skip-verify`. */
export const skipVerifyInstruction = 'SKIP_VERIFY is true: skip the verify step and the end-to-end run (step 5).';

type Context = { readonly ticket: Ticket; readonly facts: PromptFacts };

// What each placeholder of a prompt template, written `{{name}}`, stands for.
const placeholderValues: Readonly<Record<string, (context: Context) => string>> = {
  id: ({ ticket }) => ticket.id,
  title: ({ ticket }) => ticket.title,
  body: ({ ticket }) => ticket.body,
  project: ({ ticket }) => ticket.project ?? '',
  ticketPath: ({ facts }) => facts.file?.path ?? '',
  donePath: ({ facts }) => facts.file?.donePath ?? '',
  baseCommit: ({ facts }) => facts.baseCommit ?? '',
  runLog: ({ facts }) => facts.runLog,
  skipVerify: ({ facts }) => String(facts.skipVerify),
  verify: ({ facts }) => (facts.skipVerify ? skipVerifyInstruction : verifyInstruction),
};

const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

/**
 * The prompt for a ticket from a template that refers to it with `{{id}}`,
 * `{{title}}`, `{{body}}`, and `{{project}}`, and to its session with
 * `{{ticketPath}}`, `{{donePath}}`, `{{baseCommit}}`, `{{runLog}}`, `{{skipVerify}}`
 * (`true` or `false`), and `{{verify}}` (the verify instruction, which `--skip-verify`
 * swaps). `{{project}}` is empty for a ticket without a Project; the paths are empty
 * for a ticket its Source keeps in no file, and `{{baseCommit}}` before the first
 * commit. Any other placeholder stays as written.
 */
export const renderPrompt = (template: string, ticket: Ticket, facts: PromptFacts): string =>
  template.replace(PLACEHOLDER, (placeholder, name: string) =>
    Object.hasOwn(placeholderValues, name) ? placeholderValues[name]!({ ticket, facts }) : placeholder
  );
