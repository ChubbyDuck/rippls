import type { Harness } from '~/Core/Shared/Ports/Harness';

// Every run of the wrapped Harness works in the Workspace, and prints its session
// live or not, as the Engine decided for the run.
export const harnessInWorktree = (harness: Harness, cwd: string, live: boolean): Harness => ({
  name: harness.name,
  model: harness.model,
  run: (prompt, options) => harness.run(prompt, { ...options, cwd, live }),
});
