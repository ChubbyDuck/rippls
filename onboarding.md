# Rippls in one sitting

**What it is:** a CLI (`rippls`) you run inside any Git repo. It pulls tickets from a folder of Markdown files or from Linear, hands each one to a coding-agent CLI (Claude Code, Codex, Cursor, OpenCode) in its Workspace, then lands the result or escalates to a human. The Workspace is in place by default: the Repository Root on its current branch, with nothing to merge. With `workspace: worktree`, it is an isolated Git worktree that is merged on success ([ADR 0005](docs/adr/0005-in-place-workspace-by-default.md)). It is about 8,400 lines of TypeScript on Effect 4 (RC), with 14,400 lines of tests. Tests (699), typecheck and lint all pass right now.

**Defaults:** with no config, a run is a Drain of the nearest `.agents/tickets`: in place, a Concurrency of one, Claude alone on the Agent SDK, the Classifier on for the folder Source (`haiku` at `low` effort) and off for Linear, the Default Strategy for every Ticket Kind, no check command, and the commit prompt as the backstop. `--watch` makes it a Watch, which has no idle timeout unless `--idle-timeout` or `idleTimeout` sets one; `--skip-verify` tells each session to skip verify and the end-to-end run. Personal defaults go in the User config (`$XDG_CONFIG_HOME/rippls/` or `~/.config/rippls/`), which the Repository config overrides key by key. `rippls init [path]` creates the Queue of a folder, and a Repository config with every default that has a value as a commented line. The README's Defaults table names the key or flag that changes each of these.

## The one flow to hold in your head

```
rippls ──► RunEngine ────────────────────────────────────────────────────┐
           spawn N Runners, build a Ticket Stream                         │
                │                                                         │
     poll Source; the eligibility rule    claim in Ledger, or             │
     picks an Eligible ticket:        ──► replace a Stale Claim;          │
     unblocked + unclaimed + hitl:no      report `claimed`                │
     + not escalated + not done                                           │
     (a classified Source: a Classification                               │
     of ready stands in for unblocked +                                   │
     hitl:no; only the tickets whose                                      │
     Classification no longer holds go                                    │
     to the Classifier)                                                   │
     in place, before the claim: a dirty                                  │
     Repository Root halts a Drain, and makes                             │
     a Watch skip the poll                                                │
                │                                                         │
                ▼                                                         │
           ProcessTicket (one Runner, one Ticket)                         │
           1. HarnessSelector picks a Harness (rotation/schedule)         │
           2. name the Runner in the Claim                                │
           3. StrategySelector picks the Strategy of the Ticket Kind      │
           4. WorktreeManager prepares the Workspace: in place, the       │
              Repository Root; else branch `ticket-<src>-<id>`            │
           5. Strategy runs its configured steps in that Workspace        │
              (a verdict step must end with the pass signal)              │
           6. check command; when it fails, the fix prompt,               │
              up to the fix attempts                                      │
           7. commit: a dirty worktree gets the commit prompt             │
                │                                                         │
        ┌───────┴────────┐                                                │
     success           failure of a step, the check, the commit,          │
     report `done`     or the done report:                                │
     (folder: move     keep worktree, record Escalation in                │
     into done/),      Ledger, report `escalated`,                        │
     merge + close,    release Claim once it succeeds,                    │
     record done in    HALT THE WHOLE ENGINE                              │
     Ledger, finish                                                       │
     done on the                                                          │
     Source, release                                                      │
     Claim once that                                                      │
     succeeds                                                             │
                                                                          │
   on exit: report the end state the Ledger shows (`done`, ◄─────────────┘
   `escalated`, else `released`) for this Engine's Claims, and remove
   each record once its report succeeds (else it stays: a Stale Claim,
   which the next Engine finishes); then, on every exit, print the Run
   Log with its entry count, if an Agent wrote one
```

The Ledger in `<git-common-dir>/rippls/ledger/` holds every Claim, the Escalations in `escalations/`, the cleared ones in `cleared/`, done in `done/`, and the Classifications in `classifications/`, which the Classifier can give again. Its `replacing/` folder holds, per ticket, the new Claim of the one caller that is replacing its Stale Claim. `rippls status` reads it with the Source and changes nothing; `rippls retry <ticket>` reports `retried` and moves the Escalation into `cleared/`, and the next Ticket Processing of the ticket continues in its retained Ticket Worktree. In place, merge and close does nothing, the done move is a commit on the current branch (or a plain move when Git does not track the ticket), and an Escalation keeps no worktree: it records no path, and a retry leaves the tree as it is.

## Layout: hexagonal, eleven ports

The code lives in three places: `src/Core` (domain, use cases and port interfaces, with no infrastructure imports), `src/Infrastructure` (adapters) and `src/config` (config file loading: the User config merged under the Repository config, and the nearest-queue lookup of the folder Source; and `rippls init`, which creates a Queue and scaffolds the Repository config with every default that has a value as a commented line).

| Port (in `Core/**/Ports`) | Adapter(s) | Wraps |
| --- | --- | --- |
| `TicketSource` | [folder.ts](src/Infrastructure/Tickets/TicketSource/folder.ts), [linear.ts](src/Infrastructure/Tickets/TicketSource/linear.ts) | Markdown front matter / the Linear issues of a team (through `LinearApi`). `locate` gives the prompts the ticket's file and its done path; a Linear Issue has none |
| `LinearApi` | [live.ts](src/Infrastructure/Tickets/LinearApi/live.ts) | The Linear SDK: team metadata, issues, and the state, assignee, labels, and relations of an issue. Only the Linear `TicketSource` uses it |
| `StrategySelector` | [configured.ts](src/Infrastructure/Tickets/StrategySelector/configured.ts) | Kind → its own Strategy of configured steps, or the Default Strategy (`strategies` in config, the shipped Default Strategy in [EngineConfig.ts](src/Core/Shared/Domain/EngineConfig.ts)) |
| `Strategy` | [configured.ts](src/Infrastructure/Tickets/StrategySelector/configured.ts) (`configuredStrategy`) | What `StrategySelector` returns: its steps run in order through a Harness, with the outcome as a `Result` |
| `HarnessSelector` | [configured.ts](src/Infrastructure/Shared/HarnessSelector/configured.ts) | The rotation, weighted by priority, and the schedule of Harnesses from config |
| `Harness` | [agentSdk.ts](src/Infrastructure/Shared/HarnessSelector/agentSdk.ts), [registered.ts](src/Infrastructure/Shared/HarnessSelector/registered.ts) | Claude on the Agent SDK (the default for Claude): the `claude` on PATH or the configured one, every setting source, auto permission mode, the environment less `CLAUDECODE` and `CLAUDE_CODE_*`, tier aliases, the session and final message in the result, the session printed live with the stream renderer of `claude-loop` when the run asks for it, a slash command checked against the commands the session lists before the prompt is sent, and the resume command of an interrupted session ([ADR 0007](docs/adr/0007-claude-harness-on-the-agent-sdk.md)). Through Sandcastle (`via: 'sandcastle'`, and every other Harness): agent providers, the model catalog, and the keys of the Repository Root's `.sandcastle/.env` |
| `WorktreeManager` | [inPlace.ts](src/Infrastructure/Tickets/WorktreeManager/inPlace.ts), [sandcastle.ts](src/Infrastructure/Tickets/WorktreeManager/sandcastle.ts) | In place (the default `workspace`): the Repository Root on its current branch, no merge, and changed paths from `git status --porcelain -z` but the untracked files under the tickets folder. Ticket Worktrees: Sandcastle `createWorktree` + `git merge --no-ff`, and every changed path `git status --porcelain -z` lists. Both run the check command through a shell, and read the base commit of a session with `git rev-parse HEAD` |
| `Ledger` | [folder.ts](src/Infrastructure/Tickets/Ledger/folder.ts) | One Claim record per ticket in `<git-common-dir>/rippls/ledger/`, Escalations in its `escalations/` folder, cleared ones in `cleared/`, done in `done/`, the replace of a Stale Claim in `replacing/`, and one Classification record per ticket in `classifications/` ([ADR 0004](docs/adr/0004-read-only-tickets-and-the-ledger.md), [ADR 0006](docs/adr/0006-classifier-judges-eligibility.md)) |
| `Classifier` | [agentSdk.ts](src/Infrastructure/Tickets/Classifier/agentSdk.ts) | Judges the open tickets of a classified Source (`classify` on the Source, on by default for the folder Source and off for Linear): one Classification per ticket, ready, HITL, or blocked, with a reason, and a fingerprint, the hash of its model, effort, prompt, and schema. It runs `classifier.model` (`haiku`) at `classifier.effort` (`low`) on the Agent SDK with the instructions carried over from the ticket loop, no tools, no setting sources, an unsaved session, and a structured answer ([ADR 0006](docs/adr/0006-classifier-judges-eligibility.md)) |
| `RunLog` | [folder.ts](src/Infrastructure/Tickets/RunLog/folder.ts) | This run's Run Log: a file named by the run's start time in UTC, in a `run-logs` folder next to the tickets folder (for Linear, `.agents/run-logs` at the Repository Root), whose own `.gitignore` ignores everything in it |
| `FixtureWriter` | [folder.ts](src/Infrastructure/Tickets/FixtureWriter/folder.ts) | The fixture ticket files of `pnpm generate`. Only the generator uses it |

`Engine` and `Runner` are plain entities with identities and deliberately have no ports; the orchestration lives in the use cases ([ADR 0001](docs/adr/0001-separate-engine-and-runner-from-orchestration.md)).

## Reading path (about 850 lines of code covers most of it)

1. [CONTEXT.md](CONTEXT.md) is the vocabulary; every name in the code comes from it.
2. [src/index.ts](src/index.ts) defines the CLI flags and wires all the layers together. The runtime interrupts the run on the first Ctrl-C; a second one exits at once.
3. [runEngine.ts](src/Core/Tickets/Application/UseCases/RunEngine/runEngine.ts) holds the runner pool, with a line per Runner when a ticket starts and ends and live sessions only at a Concurrency of one, the stream, the end of a Drain once Idle or the idle timeout of a Watch, and the end of each Claim on exit; a Drain then lists the tickets it held back. The run prepares the folder of its Run Log at start and prints the Run Log last.
4. [processTicket.ts](src/Core/Tickets/Application/UseCases/ProcessTicket/processTicket.ts) is the lifecycle in the diagram above.
5. [entity.ts](src/Core/Tickets/Domain/Entities/Ticket/entity.ts) is the Ticket: an identity, a Title, and a body, with every other field read as a hint with a fallback; its name and full text, which the Classifier reads, fall back to its identity and body. It has no transitions: the Claim, the Escalation, and done live in the Ledger, and done also in the Source.
6. [configured.ts](src/Infrastructure/Tickets/StrategySelector/configured.ts) runs a Strategy: its configured steps in order, each with its own prompt, model demand, time limit, retries, and optional verdict.

After that, read whichever adapter you need. The tests sit next to the source and show the style: fake each port with `Layer.succeed`, as in [processTicket.test.ts](src/Core/Tickets/Application/UseCases/ProcessTicket/processTicket.test.ts).

## Things that will surprise you

- **Your local `rippls.config.ts` is silently ignored.** It exports `harnessFileConfig` with an `agents` key, but [load.ts:24-29](src/config/load.ts#L24-L29) only reads `engineFileConfig` or `default`. Runs in this repo therefore use the defaults: Claude alone on the Agent SDK and no tracing, not Cursor only with OTLP.
- **Eligibility reads `status` only as a Marker.** The one rule in [eligibility.ts](src/Core/Tickets/Domain/Services/eligibility.ts) is unblocked + unclaimed + not escalated + not done + `hitl: no`; for a classified Source (the folder Source unless it sets `classify: false`), a Classification of ready stands in for unblocked and `hitl: no`, and Markers decide nothing. A `status` of `ready-for-agent` means HITL no and `ready-for-human` HITL yes, unless the ticket states its `hitl`; any other `status` is ignored, so a `hitl: no` ticket with `status: blocked` is taken once every blocker is done.
- **One Escalation stops the run.** A failed Strategy step, check, commit, or done report escalates the ticket, and `EngineHalted` propagates out of the stream. When the Harness told the session of the Agent that failed, the Engine prints `claude --resume <session>`, and an Escalation in place holds the session. A worktree create or merge failure, after one retry, a Ticket Kind with no Strategy and no Default Strategy (`StrategyNotFound`, from a Strategy Selector other than the configured one), and a prompt whose slash command the session does not list (`SlashCommandNotFound`, from Claude on the Agent SDK) halt the run too, without an Escalation; the exit releases the Claim. In place, so does a Drain that finds the Repository Root dirty when a ticket is Eligible, before it claims one (`RepositoryRootDirty`, which lists the changed paths); a Watch logs it and skips the poll instead, and is not Idle meanwhile.
- **Every Ticket Kind runs the Default Strategy** unless config gives the Kind a Strategy of its own (`strategies.default` replaces the Default Strategy). For an unclassified Source, `prototype` and `grilling` imply `hitl: yes`, so they are not taken unless a ticket says `hitl: no`.
- **Model IDs are hard-coded for Sandcastle.** The catalog is in [registered.ts:24-54](src/Infrastructure/Shared/HarnessSelector/registered.ts#L24-L54); a Strategy asks for a tier/fast/generation and falls back to the Harness default when nothing matches. Claude on the Agent SDK names no model version: a tier maps to `haiku`, `sonnet`, or `opus`, and without one the configured `model` or the CLI's default runs.
- **A Claim from another host is never stale.** The Engine replaces a Claim whose process no longer runs on its own host, but it cannot see the processes of another host, so such a Claim keeps its ticket claimed until someone removes the Ledger record.
- **Ticket IDs are namespaced strings** (`folder:42`, `folder:auth/3`, `linear:<uuid>`), and the domain never branches on the source ([ADR 0002](docs/adr/0002-source-namespaced-string-ticket-id.md)). A folder ticket's identity is its folder below the tickets folder plus the number of its filename prefix, so renaming the slug keeps it, and moving the file to another folder or renumbering it makes a new ticket.
- **Loose ends:**
  - `StrategySelectorNoop` is not referenced by any non-test source file.
  - The version `0.0.2` is duplicated in four places.

## Working here

- **Commands:** `pnpm start` runs the CLI from source, and `pnpm test`, `pnpm typecheck` and `pnpm lint` are what CI runs. `pnpm generate` creates fixture tickets in `.agents/tickets`; `pnpm clean-tickets` deletes every numbered ticket file there, hand-written ones included.
- **Build:** `pnpm build` bundles every dependency into `dist/rippls.js` with Vite, so the package has no runtime dependencies and an install resolves none: a fresh install cannot drift from the pinned Effect RC. Every dependency is a dev dependency. `pnpm install:global` builds, packs, and installs the tarball globally with npm, a frozen copy of the checkout.
- **Effect 4 RC:** the APIs differ from v3 (`Context.Service`, `Effect.fn`, `Schema.decodeTo`). Read them from your local fork at `~/_Projects/fork/effect`, and Sandcastle from `~/_Projects/fork/sandcastle`.
- **House rules ([AGENTS.md](AGENTS.md)):** one concern per turn, implement only what was asked, pipes until they get hard to read and `Effect.gen` after that.
- **Runtime state:** `.sandcastle/worktrees/`, `.sandcastle/logs/<label>.log` (full Harness output) and `.agents/tickets/` are all gitignored.