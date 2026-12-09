import type { ToolCallId } from "./ids";
import type { JsonObjectSchema } from "./json-schema";
import type { UserMessage } from "./message";

export type {
  JsonArraySchema,
  JsonBooleanSchema,
  JsonIntegerSchema,
  JsonNullSchema,
  JsonNumberSchema,
  JsonObject,
  JsonObjectSchema,
  JsonPrimitive,
  JsonSchema,
  JsonSchemaValue,
  JsonStringSchema,
  JsonValue,
} from "./json-schema";

export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  /** Tool arguments are always a JSON object at the wire boundary. */
  readonly parameters: JsonObjectSchema;
}

/** A single tool call before execution. Arguments are still untrusted here. */
export interface ToolExecutionRequest {
  readonly callId: ToolCallId;
  readonly rootCallId?: ToolCallId;
  readonly name: string;
  readonly arguments: unknown;
}

export interface ToolExecutionInput extends ToolExecutionRequest {
  readonly signal: AbortSignal;
}

export interface ToolRunContext extends ToolExecutionInput {
  readonly cwd: string;
  deferContext(context: UserMessage): void;
  concludeTurn(): void;
}

export interface ToolContext {
  readonly cwd: string;
  readonly signal: AbortSignal;
  /**
   * Queue a user message after the current tool-result batch. With concurrent
   * tools, messages follow completion order; the default executor is sequential.
   */
  readonly deferContext?: (context: UserMessage) => void;
  /** Finish the turn after the current tool batch instead of calling the model again. */
  readonly concludeTurn?: () => void;
}

export interface ToolApprovalPrompt {
  /** Safe, concise description of the action. Do not include secrets. */
  readonly display: string;
  readonly reason: string;
}

/** Human decision required before a restricted tool call may execute. */
export interface ToolApprovalRequest extends ToolApprovalPrompt {
  readonly callId: ToolCallId;
  readonly toolName: string;
}

export type ToolApprovalOutcome =
  | { readonly kind: "approved" }
  | { readonly kind: "declined"; readonly reason?: string };

export interface ToolApprovalProvider {
  request(
    approval: ToolApprovalRequest,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ToolApprovalOutcome>;
}

export interface ToolDefinition<TArgs = unknown, TResult = unknown> extends ToolSchema {
  /** Parse and validate untrusted model-provided arguments. Throw a useful error if invalid. */
  parse(input: unknown): TArgs;
  /** Return a prompt when this call must be explicitly approved; undefined means unrestricted. */
  approval?(args: TArgs): ToolApprovalPrompt | undefined;
  execute(args: TArgs, context: ToolContext): Promise<TResult> | TResult;
  /** Convert a result into bounded, plain text for the conversation. */
  render(args: TArgs, result: TResult): string;
}

/**
 * The narrow surface the agent loop and executor need from a set of tools.
 * Implement this to plug in a different catalog without adopting ToolRegistry.
 */
export interface ToolCatalog {
  get(name: string): ToolDefinition | undefined;
  list(): readonly ToolDefinition[];
}

/** How a tool execution failed. */
export enum ToolExecutionErrorKind {
  UnknownTool = "unknown-tool",
  InvalidArguments = "invalid-arguments",
  Cancelled = "cancelled",
  Timeout = "timeout",
  Execution = "execution",
  ApprovalRequired = "approval-required",
  ApprovalDeclined = "approval-declined",
}

export interface ToolExecutionResult {
  readonly callId: ToolCallId;
  readonly name: string;
  readonly content: string;
  readonly isError: boolean;
  /** Machine-readable failure class; absent on success. */
  readonly errorKind?: ToolExecutionErrorKind;
  readonly durationMs: number;
}
