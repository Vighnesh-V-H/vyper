import { ToolCancelledError } from "../errors";
import type {
  SandboxBroker,
  SandboxCommand,
  SandboxExecutionResult,
  SandboxSpec,
} from "../types/sandbox";
import type { JsonObjectSchema } from "../types/json-schema";
import type { ToolContext, ToolDefinition } from "../types/tools";

export interface SandboxCommandPlan {
  readonly spec: SandboxSpec;
  readonly command: SandboxCommand;
}

/**
 * Define a subprocess-backed tool whose only execution path is a SandboxBroker.
 * In-process tool implementations cannot be made OS-safe by wrapping a JS
 * function; map their operation to an explicit command/worker instead.
 */
export interface DefineSandboxedCommandToolOptions<TArgs, TResult> {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonObjectSchema;
  readonly parse: (input: unknown) => TArgs;
  readonly broker: SandboxBroker;
  readonly plan: (args: TArgs, context: ToolContext) => SandboxCommandPlan | Promise<SandboxCommandPlan>;
  readonly result: (
    args: TArgs,
    execution: SandboxExecutionResult,
    plan: SandboxCommandPlan,
  ) => TResult | Promise<TResult>;
  readonly render: (args: TArgs, result: TResult) => string;
}

/** Create a generic command tool with explicit process-level sandboxing. */
export function defineSandboxedCommandTool<TArgs, TResult>(
  options: DefineSandboxedCommandToolOptions<TArgs, TResult>,
): ToolDefinition<TArgs, TResult> {
  return {
    name: options.name,
    description: options.description,
    parameters: options.parameters,
    parse: options.parse,
    async execute(args, context) {
      if (context.signal.aborted) throw new ToolCancelledError();
      const plan = await options.plan(args, context);
      const execution = await options.broker.run(plan.spec, plan.command, {
        signal: context.signal,
      });
      if (context.signal.aborted || execution.terminationReason === "cancelled") {
        throw new ToolCancelledError();
      }
      return await options.result(args, execution, plan);
    },
    render: options.render,
  };
}
