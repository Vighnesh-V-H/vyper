export type TuiCommandAction = "new" | "exit" | "resume";

export interface TuiCommand {
  readonly name: string;
  readonly description: string;
  readonly action: TuiCommandAction;
}

/** Every slash command handled by the TUI, including aliases. */
export const COMMANDS: readonly TuiCommand[] = [
  { name: "/new", description: "Start a fresh chat", action: "new" },
  { name: "/clear", description: "Start a fresh chat", action: "new" },
  {
    name: "/resume",
    description: "Resume a saved session",
    action: "resume",
  },
  { name: "/exit", description: "Quit Vyper", action: "exit" },
  { name: "/quit", description: "Quit Vyper", action: "exit" },
];

/** Show all commands for `/`, and narrow the list as the user types. */
export function matchingCommands(value: string): readonly TuiCommand[] {
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("/")) return [];
  if (/\s/.test(trimmed)) return [];
  return COMMANDS.filter((command) => command.name.startsWith(trimmed.toLowerCase()));
}

export interface ParsedCommand {
  readonly command: TuiCommand;
  /** Everything after the command name, trimmed; empty when there are no args. */
  readonly args: string;
}

/**
 * Parse a submitted line into a known command and its arguments. Unknown
 * commands and ordinary prompts return `undefined` and go to the agent.
 */
export function parseCommand(value: string): ParsedCommand | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;

  const separator = trimmed.search(/\s/);
  const name = (separator < 0 ? trimmed : trimmed.slice(0, separator)).toLowerCase();
  const command = COMMANDS.find((item) => item.name === name);
  if (command === undefined) return undefined;

  const args = separator < 0 ? "" : trimmed.slice(separator).trim();
  return { command, args };
}
