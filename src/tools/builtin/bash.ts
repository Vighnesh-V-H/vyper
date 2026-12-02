import {
  ERROR_MESSAGES,
  ToolCancelledError,
  ToolExecutionError,
  ToolTimeoutError,
} from "../../errors";
import type { SandboxBroker, SandboxSpec } from "../../types/sandbox";
import type { JsonObjectSchema, JsonSchemaValue } from "../../types/json-schema";
import type { ToolContext } from "../../types/tools";
import { readArguments, requiredNonBlankString } from "../arguments";
import { defineTool } from "../define-tool";

const parameters = {
  type: "object",
  properties: {
    command: { type: "string", description: "Command and arguments; no shell is implied" },
  },
  required: ["command"],
  additionalProperties: false,
} as const satisfies JsonObjectSchema;

type BashArgs = JsonSchemaValue<typeof parameters>;

export interface BashSandboxOptions {
  readonly broker: SandboxBroker;
  /** Return a canonical, policy-compiled spec for this command and tool call. */
  readonly createSpec: (
    context: ToolContext,
    argv: readonly string[],
  ) => SandboxSpec | Promise<SandboxSpec>;
}

function parse(input: unknown): BashArgs {
  const value = readArguments(input);
  return {
    command: requiredNonBlankString(
      value,
      "command",
      ERROR_MESSAGES.tools.commandMustBeNonEmptyString,
    ).trim(),
  };
}

/**
 * Split a simple command line into argv without invoking a shell. Quotes group
 * an argument; expansions, substitutions, pipes, and redirections have no
 * special meaning. Use `bash -c ...` only when the sandbox profile allows bash.
 */
export function parseCommandArguments(command: string): readonly string[] {
  const tokens: string[] = [];
  let token = "";
  let tokenStarted = false;
  let quote: "single" | "double" | undefined;
  let escaping = false;

  for (const character of command) {
    if (escaping) {
      token += character;
      tokenStarted = true;
      escaping = false;
      continue;
    }
    if (quote === "single") {
      if (character === "'") quote = undefined;
      else token += character;
      tokenStarted = true;
      continue;
    }
    if (quote === "double") {
      if (character === '"') quote = undefined;
      else if (character === "\\") escaping = true;
      else token += character;
      tokenStarted = true;
      continue;
    }
    if (character === "\\") {
      escaping = true;
      tokenStarted = true;
    } else if (character === "'") {
      quote = "single";
      tokenStarted = true;
    } else if (character === '"') {
      quote = "double";
      tokenStarted = true;
    } else if (/\s/.test(character)) {
      if (tokenStarted) {
        tokens.push(token);
        token = "";
        tokenStarted = false;
      }
    } else {
      token += character;
      tokenStarted = true;
    }
  }
  if (escaping || quote !== undefined) {
    throw new ToolExecutionError("Command has an unterminated quote or escape.");
  }
  if (tokenStarted) tokens.push(token);
  if (tokens.length === 0 || tokens[0]!.length === 0) {
    throw new ToolExecutionError("Command must start with a non-empty executable.");
  }
  return tokens;
}

/**
 * Create a command tool that delegates every subprocess to an OS SandboxBroker.
 * The default exported `bash` tool is deliberately disabled until an
 * application supplies a verified sandbox and policy-compiled spec.
 */
export function createBashTool(options?: BashSandboxOptions) {
  return defineTool({
    name: "bash",
    description: `Run a command in an OS sandbox. No shell is invoked implicitly; arguments are passed directly. Shell scripts require an explicit shell executable and are subject to the sandbox profile. Without a configured OS SandboxBroker, command execution is disabled.`,
    parameters,
    parse,
    async execute({ command }, context) {
      if (!options) {
        throw new ToolExecutionError(
          "Command execution is disabled: configure an OS SandboxBroker before enabling the bash tool.",
        );
      }
      if (context.signal.aborted) throw new ToolCancelledError();

      const argv = parseCommandArguments(command);
      const [executable, ...args] = argv;
      const spec = await options.createSpec(context, argv);
      const result = await options.broker.run(
        spec,
        { executable: executable!, args },
        { signal: context.signal },
      );
      if (context.signal.aborted || result.terminationReason === "cancelled") {
        throw new ToolCancelledError();
      }
      if (result.timedOut || result.terminationReason === "timeout") {
        throw new ToolTimeoutError(spec.limits.wallTimeMs);
      }

      const output = [result.stdout, result.stderr]
        .filter((part) => part.length > 0)
        .join("\n")
        .trimEnd();
      if (result.exitCode !== 0 || result.terminationReason === "output-limit") {
        const status = result.terminationReason === "output-limit"
          ? "output limit exceeded"
          : `exit code ${result.exitCode ?? "unknown"}`;
        throw new ToolExecutionError(
          output.length > 0 ? `${status}:\n${output}` : `Command failed with ${status}.`,
        );
      }
      return output || "(no output)";
    },
    render: (_args, result) => result,
  });
}

/** Fails closed by default: it never executes commands as the host process. */
export const bash = createBashTool();
