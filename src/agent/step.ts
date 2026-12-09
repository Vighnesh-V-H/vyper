import { ContextError, ERROR_MESSAGES, toError } from "../errors";
import type { PreparedContext } from "../types/context";
import type { ToolCallId } from "../types/ids";
import type { Message } from "../types/message";
import {
  appendUserMessage,
  normalizeConversation,
  validateConversation,
} from "./conversation";

const FINAL_STEP_INSTRUCTION =
  "You have reached the final step of this run. Do not call any tools. Answer the user using the information already available.";

export interface PreparedStep {
  readonly messages: Message[];
  readonly toolCallIds: Set<ToolCallId>;
  readonly system: string;
  readonly compacted: boolean;
  readonly tokensEstimated: number;
}

/**
 * Validate a context rewrite before it can reach the model. A manager may
 * compact history, but the result must still be a valid conversation with
 * every tool call paired to its results.
 */
export function validatePreparedContext(
  prepared: PreparedContext,
  fallbackSystem: string,
): PreparedStep {
  if (
    !prepared ||
    !Array.isArray(prepared.messages) ||
    typeof prepared.compacted !== "boolean" ||
    typeof prepared.tokensEstimated !== "number" ||
    !Number.isFinite(prepared.tokensEstimated) ||
    prepared.tokensEstimated < 0
  ) {
    throw new ContextError(ERROR_MESSAGES.context.invalidPreparedContext);
  }
  if (prepared.system !== undefined && typeof prepared.system !== "string") {
    throw new ContextError(ERROR_MESSAGES.context.systemPromptMustBeString);
  }

  let messages: Message[];
  let toolCallIds: Set<ToolCallId>;
  try {
    messages = normalizeConversation(prepared.messages);
    toolCallIds = validateConversation(messages);
  } catch (error) {
    const failure = toError(error);
    throw new ContextError(
      ERROR_MESSAGES.context.invalidMessages(failure.message),
      { cause: failure },
    );
  }

  return {
    messages,
    toolCallIds,
    system: prepared.system ?? fallbackSystem,
    compacted: prepared.compacted,
    tokensEstimated: prepared.tokensEstimated,
  };
}

export function buildRequestMessages(
  history: readonly Message[],
  system: string,
  finalStep: boolean,
): Message[] {
  // The final step is forced tool-free so the run can end with an answer
  // instead of another assistant/tool pair.
  const messages: Message[] =
    system.length > 0
      ? [{ role: "system", content: system }, ...history]
      : [...history];
  if (finalStep) appendUserMessage(messages, FINAL_STEP_INSTRUCTION);
  return messages;
}
