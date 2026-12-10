import type { TokenMeter, TokenUsage } from "../types/context";
import type { Message } from "../types/message";

function estimateChars(message: Message): number {
  if (message.role === "assistant") {
    let chars = message.content?.length ?? 0;
    for (const call of message.toolCalls ?? []) {
      chars += call.name.length + JSON.stringify(call.arguments).length;
    }
    return chars;
  }

  return (
    message.content.length +
    (message.role === "tool" ? message.toolCallId.length : 0)
  );
}

/** Estimate one message in isolation, for budgeted suffix selection. */
export function estimateMessageTokens(message: Message): number {
  return Math.ceil(estimateChars(message) / 4);
}

export class CharTokenMeter implements TokenMeter {
  private _lastInputTokens: number | undefined;

  get lastInputTokens(): number | undefined {
    return this._lastInputTokens;
  }

  estimate(messages: readonly Message[]): number {
    let tokens = 0;
    for (const message of messages) tokens += estimateMessageTokens(message);
    return tokens;
  }

  measureText(text: string): number {
    return Math.ceil(text.length / 4);
  }

  record(usage: TokenUsage): void {
    this._lastInputTokens = usage.inputTokens;
  }
}
