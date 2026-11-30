import { exec } from "node:child_process";
import { promisify } from "node:util";
import {
  ERROR_MESSAGES,
  ToolCancelledError,
  ToolExecutionError,
  errorMessage,
} from "../../errors";
import type { JsonObjectSchema, JsonSchemaValue } from "../../types/json-schema";
import { isNonEmptyString } from "../../util/is-non-empty-string";
import { isRecord } from "../../util/is-record";
import { omitUndefined } from "../../util/omit-undefined";
import { readArguments, requiredNonBlankString } from "../arguments";
import { defineTool } from "../define-tool";

const MAX_COMMAND_LENGTH = 500;

const parameters = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "Shell command to execute",
    },
  },
  required: ["command"],
  additionalProperties: false,
} as const satisfies JsonObjectSchema;

type BashArgs = JsonSchemaValue<typeof parameters>;

interface ExecFailure {
  readonly message: string;
  readonly code?: number | string;
  readonly stdout?: string;
  readonly stderr?: string;
}

const run = promisify(exec);
const SAFE_COMMANDS = new Set([
  "ls",
  "pwd",
  "which",
  "head",
  "tail",
  "wc",
  "git",
]);

function parse(input: unknown): BashArgs {
  const value = readArguments(input);
  const command = requiredNonBlankString(
    value,
    "command",
    ERROR_MESSAGES.tools.commandMustBeNonEmptyString,
  ).trim();
  if (command.length > MAX_COMMAND_LENGTH) {
    throw new Error(ERROR_MESSAGES.tools.commandTooLong(MAX_COMMAND_LENGTH));
  }
  return { command };
}

function isSafe(command: string): boolean {
  if (/[;&|`$<>\n\r]/.test(command) || /\$\(|\\/.test(command)) return false;
  const [program, subcommand, ...args] = command.split(/\s+/);
  if (!program || !SAFE_COMMANDS.has(program)) return false;
  if (program !== "git") return true;
  return subcommand === "status" && args.length === 0;
}

/** Read the fields Node's child_process errors expose, without trusting them. */
function readExecFailure(error: unknown): ExecFailure {
  if (!isRecord(error)) return { message: errorMessage(error) };

  const { code, stdout, stderr } = error;
  return omitUndefined({
    message: errorMessage(error),
    code:
      typeof code === "number" || typeof code === "string" ? code : undefined,
    stdout: isNonEmptyString(stdout) ? stdout : undefined,
    stderr: isNonEmptyString(stderr) ? stderr : undefined,
  });
}

export const bash = defineTool({
  name: "bash",
  description: `Run one shell command in the working directory. Read-only inspection commands on the automatic allowlist run directly; every other command requires explicit human approval before execution.\nWHEN TO USE: Running simple read-only inspection commands such as ls, pwd, head, tail, wc, which, or git status. Ask before any other command.\nWHEN NOT TO USE: Reading a file (use read) or searching file contents (use grep).\nARGUMENTS:\n- command (string, required): Exact command to execute; limited to ${MAX_COMMAND_LENGTH} characters. The human approval prompt displays the command verbatim.`,
  parameters,
  parse,
  approval: ({ command }) => isSafe(command)
    ? undefined
    : {
        display: `Execute command ${JSON.stringify(command)}`,
        reason: "This command is outside the automatic read-only allowlist.",
      },
  async execute({ command }, { cwd, signal }) {
    if (signal.aborted) throw new ToolCancelledError();
    try {
      const { stdout, stderr } = await run(command, {
        cwd,
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        signal,
      });
      const output = [stdout, stderr]
        .filter((part) => part.length > 0)
        .join("\n");
      return output.trimEnd() || "(no output)";
    } catch (error) {
      const failure = readExecFailure(error);
      if (signal.aborted) throw new ToolCancelledError();
      const output = [failure.stdout, failure.stderr]
        .filter(isNonEmptyString)
        .join("\n");
      throw new ToolExecutionError(
        ERROR_MESSAGES.tools.commandFailed(
          failure.code,
          output,
          failure.message,
        ),
        { cause: error },
      );
    }
  },
  render: (_args, result) => result,
});
