import { ConfigurationError, ERROR_MESSAGES } from "../errors";
import type {
  SummarizeInput,
  SummarizeResult,
  Summarizer,
  TokenMeter,
} from "../types/context";
import type { Message } from "../types/message";
import type { Model } from "../types/model";
import { CharTokenMeter } from "./token-meter";

const DEFAULT_SUMMARY_INSTRUCTIONS = [
  "You summarize conversations between a coding agent and its user.",
  "Preserve the user's goals, decisions, constraints, file paths, commands,",
  "important tool results, changes already made, and unresolved work.",
  "Compress routine chatter and raw file contents. Return only the summary.",
].join("\n");

const DEFAULT_MAX_INPUT_TOKENS = 32_000;

export interface ModelSummarizerOptions {
  readonly model: Model;
  /** Overrides the built-in summarization instructions. */
  readonly instructions?: string;
  /** Bound for one summarization request. Defaults to 32k tokens. */
  readonly maxInputTokens?: number;
  /** Injectable meter for deterministic tests. */
  readonly meter?: TokenMeter;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "[unserializable arguments]";
  }
}

function renderMessage(message: Message): string {
  switch (message.role) {
    case "system":
      return `System: ${message.content}`;
    case "user":
      return `User: ${message.content}`;
    case "tool":
      return `Tool result ${message.toolCallId}: ${message.content}`;
    case "assistant": {
      const lines: string[] = [];
      if (message.content !== undefined && message.content.length > 0) {
        lines.push(`Assistant: ${message.content}`);
      }
      for (const call of message.toolCalls ?? []) {
        lines.push(
          `Tool call ${call.id} ${call.name}(${safeJson(call.arguments)})`,
        );
      }
      return lines.join("\n");
    }
  }
}

function boundTranscript(
  text: string,
  maxTokens: number,
  meter: TokenMeter,
): string {
  if (meter.measureText(text) <= maxTokens) return text;

  const maxChars = Math.max(1, maxTokens * 4);
  const marker = `\n... [truncated ${Math.max(0, text.length - maxChars)} characters] ...\n`;
  if (maxChars <= marker.length + 2) return text.slice(0, maxChars);

  const bodyLength = maxChars - marker.length;
  const headLength = Math.floor(bodyLength * 0.6);
  const tailLength = bodyLength - headLength;
  return `${text.slice(0, headLength)}${marker}${text.slice(-tailLength)}`;
}

/**
 * A model-backed summarizer for `CompactingContext`.
 *
 * It depends only on the provider-neutral `Model` contract. Long transcripts
 * are truncated in the middle, keeping both the opening context and the most
 * recent history, so one summarize call cannot itself overflow the window.
 */
export class ModelSummarizer implements Summarizer {
  readonly #model: Model;
  readonly #instructions: string;
  readonly #maxInputTokens: number;
  readonly #meter: TokenMeter;

  constructor(options: ModelSummarizerOptions) {
    if (!options.model || typeof options.model.generate !== "function") {
      throw new ConfigurationError(
        ERROR_MESSAGES.agent.modelMustProvideGenerate,
      );
    }
    const maxInputTokens =
      options.maxInputTokens === undefined
        ? DEFAULT_MAX_INPUT_TOKENS
        : options.maxInputTokens;
    if (!Number.isInteger(maxInputTokens) || maxInputTokens <= 0) {
      throw new ConfigurationError(
        ERROR_MESSAGES.context.summaryInputTokensMustBePositiveInteger,
      );
    }
    this.#model = options.model;
    this.#instructions =
      options.instructions ?? DEFAULT_SUMMARY_INSTRUCTIONS;
    this.#maxInputTokens = maxInputTokens;
    this.#meter = options.meter ?? new CharTokenMeter();
  }

  async summarize({
    messages,
    previousSummary,
    signal,
  }: SummarizeInput): Promise<SummarizeResult> {
    const parts: string[] = [];
    if (previousSummary !== undefined && previousSummary.length > 0) {
      parts.push(`Previous summary:\n${previousSummary}`);
    }
    parts.push(`Conversation to summarize:\n${messages.map(renderMessage).join("\n\n")}`);
    const prompt = boundTranscript(
      parts.join("\n\n"),
      this.#maxInputTokens,
      this.#meter,
    );

    const response = await this.#model.generate({
      messages: [
        { role: "system", content: this.#instructions },
        { role: "user", content: prompt },
      ],
      tools: [],
      ...(signal === undefined ? {} : { signal }),
    });
    const summary = response.text?.trim() ?? "";
    return { summary };
  }
}
