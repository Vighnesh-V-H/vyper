import type { ToolCallId } from "../types/ids";
import type { ModelResponse } from "../types/model";
import { ToolExecutionErrorKind } from "../types/tools";
import type { ToolExecutionResult } from "../types/tools";
import { isRecord } from "../util/is-record";
import { omitUndefined } from "../util/omit-undefined";

/** Clone a response before exposing it to event handlers. */
export function cloneResponseForEvent(response: ModelResponse): ModelResponse {
  return omitUndefined({
    text: response.text,
    toolCalls: response.toolCalls.map((call) => ({
      id: call.id,
      name: call.name,
      arguments: structuredClone(call.arguments),
    })),
    usage: response.usage === undefined ? undefined : { ...response.usage },
  });
}

/**
 * Tool results are flat, primitive-only records, so a shallow copy fully
 * isolates event handlers from the result later written into conversation
 * history.
 */
export function cloneToolResultForEvent(
  result: ToolExecutionResult,
): ToolExecutionResult {
  return { ...result };
}

/** Best-effort text extraction for a response captured during cancellation. */
export function responseText(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.text !== "string") return undefined;
  return value.text;
}

export function syntheticToolResult(
  callId: ToolCallId,
  name: string,
  content: string,
  errorKind:
    | ToolExecutionErrorKind.Cancelled
    | ToolExecutionErrorKind.Execution,
): ToolExecutionResult {
  return { callId, name, content, isError: true, errorKind, durationMs: 0 };
}
