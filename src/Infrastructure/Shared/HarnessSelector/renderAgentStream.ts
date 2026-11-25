// Human-friendly renderer for Claude Agent SDK messages (`SDKMessage`).
// The SDK yields typed message objects rather than a text stream, and ships no renderer of its own,
// so this module turns them into small, legible, colored blocks.
// Ported as it is from `claude-loop`, and untested there too, but for what lint asks: `str`
// writes an object as JSON, and the offset and limit of a Read go through `str`. Claude on
// the Agent SDK prints a session with it when the run is live.

import type { SDKMessage, SDKResultMessage, SDKSystemMessage } from '@anthropic-ai/claude-agent-sdk';

const color = process.stdout.isTTY;
const c = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
export const dim = (s: string) => c('2', s);
export const bold = (s: string) => c('1', s);
export const red = (s: string) => c('31', s);
export const green = (s: string) => c('32', s);
export const yellow = (s: string) => c('33', s);
export const blue = (s: string) => c('34', s);
export const cyan = (s: string) => c('36', s);

const MAX_LINE = 140;
const INDENT = '    ';
const SUBAGENT = '│ ';
const trunc = (s: string, n = MAX_LINE): string => (s.length <= n ? s : s.slice(0, n - 1) + '…');
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
const str = (v: unknown): string =>
  typeof v === 'string' ? v : v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v as number);

type ToolInput = Record<string, unknown>;
type Todo = { content?: string; status?: string };

/** A tool result's text: a string, or the text blocks of a block array. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: { type?: string; text?: string }) =>
      block?.type === 'text' ? str(block.text) : block?.type === 'image' ? '[image]' : ''
    )
    .join(' ');
}

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${Math.round(s - m * 60)}s`;
}

const fmtTokens = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

export interface StreamRenderer {
  /** Prints one SDK message. */
  readonly render: (message: SDKMessage) => void;
  /** The session id from the `init` message, once it has arrived. */
  readonly sessionId: () => string | undefined;
}

export function createStreamRenderer({ repoRoot }: { repoRoot: string }): StreamRenderer {
  const tallies = {
    tools: new Map<string, number>(),
    toolErrors: 0,
    startedAt: Date.now(),
  };
  /** tool_use_id → tool name, so a result can be formatted for the tool that produced it. */
  const pending = new Map<string, string>();
  let sessionId: string | undefined;

  const rel = (p: string): string => {
    if (!p) return p;
    const prefix = repoRoot.endsWith('/') ? repoRoot : `${repoRoot}/`;
    return p.startsWith(prefix) ? p.slice(prefix.length) : p;
  };

  const out = (line: string, nested: boolean) => console.log(nested ? dim(SUBAGENT) + line : line);

  function formatToolInput(name: string, input: ToolInput): string {
    switch (name) {
      case 'Read': {
        const offset = input.offset ? ` +${str(input.offset)}` : '';
        const limit = input.limit ? ` (${str(input.limit)} lines)` : '';
        return `${rel(str(input.file_path))}${offset}${limit}`;
      }
      case 'Write':
        return `${rel(str(input.file_path))} ${dim(`(${str(input.content).length}B)`)}`;
      case 'Edit':
      case 'MultiEdit': {
        const preview = oneLine(str(input.old_string)).slice(0, 60);
        return preview ? `${rel(str(input.file_path))} ${dim(`"${preview}…"`)}` : rel(str(input.file_path));
      }
      case 'NotebookEdit':
        return rel(str(input.notebook_path));
      case 'Bash': {
        const cmd = oneLine(str(input.command));
        return input.description ? `${dim(`[${str(input.description)}]`)} ${cmd}` : cmd;
      }
      case 'Glob':
      case 'Grep':
        return `${str(input.pattern)} ${dim(rel(str(input.path)))}`.trim();
      case 'Agent':
      case 'Task':
        return `${dim(`[${str(input.subagent_type) || 'agent'}]`)} ${str(input.description)}`;
      case 'Skill':
        return `${str(input.skill)} ${dim(str(input.args))}`.trim();
      case 'WebFetch':
        return str(input.url);
      case 'WebSearch':
        return str(input.query);
      case 'TodoWrite':
        return dim(`${Array.isArray(input.todos) ? input.todos.length : 0} items`);
      default:
        return dim(trunc(JSON.stringify(input), 120));
    }
  }

  function printTodos(input: ToolInput, nested: boolean) {
    if (!Array.isArray(input.todos)) return;
    for (const todo of input.todos as Array<Todo>) {
      const mark =
        todo.status === 'completed' ? green('[x]') : todo.status === 'in_progress' ? yellow('[~]') : dim('[ ]');
      out(`${INDENT}${mark} ${todo.status === 'completed' ? dim(str(todo.content)) : str(todo.content)}`, nested);
    }
  }

  function printToolStart(id: string, name: string, input: ToolInput, nested: boolean) {
    pending.set(id, name);
    tallies.tools.set(name, (tallies.tools.get(name) ?? 0) + 1);
    out(`${green('▸')} ${bold(cyan(name.padEnd(10)))} ${formatToolInput(name, input)}`, nested);
    if (name === 'TodoWrite') printTodos(input, nested);
  }

  function printToolResult(id: string, content: unknown, isError: boolean, nested: boolean) {
    const name = pending.get(id);
    pending.delete(id);
    // The todo list itself was printed with the call; its result is only an acknowledgement.
    if (name === 'TodoWrite' && !isError) return;
    const text = resultText(content);
    const summary =
      name === 'Read' && !isError
        ? `${text.split('\n').length} lines`
        : trunc(oneLine(text), MAX_LINE - INDENT.length - 4);
    if (isError) tallies.toolErrors += 1;
    if (!summary) return;
    out(`${INDENT}${isError ? red('✗') : dim('↳')} ${isError ? red(summary) : dim(summary)}`, nested);
  }

  function printInit(message: SDKSystemMessage) {
    sessionId = message.session_id;
    console.log(
      dim('━'.repeat(40)) +
        ` ${bold(blue('start'))} ` +
        dim(
          `model=${message.model} mode=${message.permissionMode} cli=${message.claude_code_version} ` +
            `session=${message.session_id.slice(0, 8)}`
        )
    );
  }

  function printSummary(message: SDKResultMessage) {
    const failed = message.is_error || message.subtype !== 'success';
    const dur = message.duration_ms ?? Date.now() - tallies.startedAt;
    const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = message.usage;
    const inTokens = input_tokens + cache_read_input_tokens + cache_creation_input_tokens;
    const tools = [...tallies.tools.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}×${v}`)
      .join(' ');
    const err = tallies.toolErrors ? red(` ${tallies.toolErrors} tool err`) : '';
    console.log();
    console.log(
      dim('━'.repeat(40)) +
        ` ${bold(failed ? red(message.subtype === 'success' ? 'error' : message.subtype) : green('done'))}` +
        ` ${dim(
          `dur=${fmtDuration(dur)} turns=${message.num_turns} ` +
            `in=${fmtTokens(inTokens)} (cached ${fmtTokens(cache_read_input_tokens)}) out=${fmtTokens(output_tokens)} ` +
            `cost=$${message.total_cost_usd.toFixed(2)}`
        )}` +
        err
    );
    if (tools) console.log(dim(`    tools: ${tools}`));
    if (message.subtype !== 'success') {
      for (const error of message.errors) console.log(red(`    ${error}`));
    } else if (message.is_error && message.result) {
      console.log(red(`    ${trunc(oneLine(message.result))}`));
    }
  }

  function render(message: SDKMessage) {
    switch (message.type) {
      case 'system':
        switch (message.subtype) {
          case 'init':
            printInit(message);
            return;
          case 'api_retry':
            console.log(
              yellow(
                `  ⟳ API retry ${message.attempt}/${message.max_retries} in ${fmtDuration(message.retry_delay_ms)}` +
                  ` (${message.error_status ?? '—'} ${message.error})`
              )
            );
            return;
          case 'compact_boundary': {
            const { trigger, pre_tokens, post_tokens } = message.compact_metadata;
            const after = post_tokens === undefined ? '' : ` → ${fmtTokens(post_tokens)}`;
            console.log(dim(`  ⇣ context compacted (${trigger}) ${fmtTokens(pre_tokens)}${after} tokens`));
            return;
          }
          case 'task_notification':
            console.log(
              (message.status === 'completed' ? dim : red)(`  ◆ background task ${message.task_id} ${message.status}`)
            );
            return;
          default:
            return;
        }
      case 'assistant': {
        const nested = message.parent_tool_use_id !== null;
        if (message.error) console.log(red(`  ✗ assistant error: ${message.error}`));
        for (const block of message.message.content) {
          if (block.type === 'text' && block.text.trim()) {
            for (const line of block.text.split('\n')) {
              if (line.trim()) out(nested ? dim(line) : line, nested);
            }
          } else if (block.type === 'tool_use') {
            printToolStart(block.id, block.name, (block.input ?? {}) as ToolInput, nested);
          }
        }
        return;
      }
      case 'user': {
        const content = message.message.content;
        if (typeof content === 'string') return;
        const nested = message.parent_tool_use_id !== null;
        for (const block of content) {
          if (block.type === 'tool_result') {
            printToolResult(block.tool_use_id, block.content, Boolean(block.is_error), nested);
          }
        }
        return;
      }
      case 'result':
        printSummary(message);
        return;
      default:
        return;
    }
  }

  return { render, sessionId: () => sessionId };
}
