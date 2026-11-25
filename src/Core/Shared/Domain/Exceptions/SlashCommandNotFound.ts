import { Data } from 'effect';

/**
 * A prompt starts with a slash command that the session does not list, so the
 * Harness did not send it. It names the command without its slash.
 */
export class SlashCommandNotFound extends Data.TaggedError('SlashCommandNotFound')<{
  readonly command: string;
}> {
  override get message(): string {
    return `the session has no /${this.command} command`;
  }
}
