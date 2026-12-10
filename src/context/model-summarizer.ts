import {
  ConfigurationError,
  ContextError,
  ERROR_MESSAGES,
} from "../errors";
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
const PROMPT_HEADER = "Conversation to summarize:\n";
const PREVIOUS_HEADER = "Previous summary:\n";
const CLIP_MARKER = "\n... [earlier summary clipped] ...\n";
const SUMMARY_BUDGET_FRACTION = 0.25;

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

interface TextChunk {
  readonly text: string;
  readonly rest: string;
}

/**
 * Take the largest prefix that keeps `prefix + text` within the request
 * budget. A natural boundary is used when one exists near the cut, so chunks
 * usually end between turns instead of in the middle of a sentence.
 */
function takeChunk(
  text: string,
  prefix: string,
  maxPromptTokens: number,
  meter: TokenMeter,
): TextChunk {
  if (meter.measureText(prefix + text) <= maxPromptTokens) {
    return { text, rest: "" };
  }

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (meter.measureText(prefix + text.slice(0, mid)) <= maxPromptTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  let end = safePrefixLength(text, low);
  if (end <= 0) {
    throw new ContextError(
      ERROR_MESSAGES.context.summarizerInputBudgetTooSmall(
        meter.measureText(prefix) + 1,
        maxPromptTokens,
      ),
    );
  }

  const boundary = preferredBoundary(text, end);
  if (boundary > Math.floor(end * 0.5)) end = boundary;
  end = safePrefixLength(text, end);
  if (end <= 0) {
    throw new ContextError(
      ERROR_MESSAGES.context.summarizerInputBudgetTooSmall(
        meter.measureText(prefix) + 1,
        maxPromptTokens,
      ),
    );
  }

  return { text: text.slice(0, end), rest: text.slice(end) };
}

/**
 * Bound a model-generated summary before putting it back into the next request.
 * Raw conversation and the caller's previous summary are never clipped this
 * way; only the rolling summary is reduced when the model returns something
 * unexpectedly large.
 */
function clipText(
  text: string,
  maxTokens: number,
  meter: TokenMeter,
): string {
  if (maxTokens <= 0) return "";
  if (meter.measureText(text) <= maxTokens) return text;

  const markerTokens = meter.measureText(CLIP_MARKER);
  if (maxTokens <= markerTokens + 2) {
    return text.slice(
      0,
      safePrefixLength(text, fitPrefixLength(text, maxTokens, meter)),
    );
  }

  const bodyBudget = maxTokens - markerTokens;
  const headBudget = Math.max(1, Math.floor(bodyBudget * 0.6));
  const tailBudget = Math.max(1, bodyBudget - headBudget);
  const headLength = safePrefixLength(
    text,
    fitPrefixLength(text, headBudget, meter),
  );
  const tailStart = safeSuffixStart(
    text,
    fitSuffixStart(text, tailBudget, meter),
  );
  if (headLength >= tailStart) {
    return text.slice(
      0,
      safePrefixLength(text, fitPrefixLength(text, maxTokens, meter)),
    );
  }
  return `${text.slice(0, headLength)}${CLIP_MARKER}${text.slice(tailStart)}`;
}

function fitPrefixLength(
  text: string,
  maxTokens: number,
  meter: TokenMeter,
): number {
  if (maxTokens <= 0) return 0;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (meter.measureText(text.slice(0, mid)) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return low;
}

function fitSuffixStart(
  text: string,
  maxTokens: number,
  meter: TokenMeter,
): number {
  if (maxTokens <= 0) return text.length;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (meter.measureText(text.slice(text.length - mid)) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.length - low;
}

function safePrefixLength(text: string, length: number): number {
  if (length <= 0) return 0;
  if (length >= text.length) return text.length;
  const code = text.charCodeAt(length - 1);
  return code >= 0xd800 && code <= 0xdbff ? length - 1 : length;
}

function safeSuffixStart(text: string, start: number): number {
  if (start <= 0) return 0;
  if (start >= text.length) return text.length;
  const code = text.charCodeAt(start);
  return code >= 0xdc00 && code <= 0xdfff ? start + 1 : start;
}

function preferredBoundary(text: string, maxEnd: number): number {
  if (maxEnd <= 1) return maxEnd;
  const floor = Math.floor(maxEnd * 0.5);
  for (const delimiter of ["\n\n", "\n", ". ", " "]) {
    const index = text.lastIndexOf(delimiter, maxEnd - 1);
    if (index >= floor) return index + delimiter.length;
  }
  return maxEnd;
}

/**
 * A model-backed summarizer for `CompactingContext`.
 *
 * It depends only on the provider-neutral `Model` contract. Transcripts larger
 * than `maxInputTokens` are fed to the model in sequential chunks, carrying the
 * running summary forward, so no part of the conversation is skipped before it
 * has been summarized.
 */
export class ModelSummarizer implements Summarizer {
  readonly maxInputTokens: number;
  readonly #model: Model;
  readonly #instructions: string;
  readonly #meter: TokenMeter;
  readonly #systemTokens: number;
  readonly #summaryBudgetTokens: number;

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

    this.maxInputTokens = maxInputTokens;
    this.#model = options.model;
    this.#instructions =
      options.instructions ?? DEFAULT_SUMMARY_INSTRUCTIONS;
    this.#meter = options.meter ?? new CharTokenMeter();
    this.#systemTokens = this.#meter.measureText(this.#instructions);
    this.#summaryBudgetTokens = Math.max(
      1,
      Math.floor(maxInputTokens * SUMMARY_BUDGET_FRACTION),
    );

    const minimumPromptTokens =
      this.#systemTokens +
      this.#meter.measureText(PREVIOUS_HEADER) +
      this.#summaryBudgetTokens +
      this.#meter.measureText(`\n\n${PROMPT_HEADER}`) +
      1;
    if (minimumPromptTokens > maxInputTokens) {
      throw new ConfigurationError(
        ERROR_MESSAGES.context.summarizerInputBudgetTooSmall(
          minimumPromptTokens,
          maxInputTokens,
        ),
      );
    }
  }

  async summarize({
    messages,
    previousSummary,
    signal,
  }: SummarizeInput): Promise<SummarizeResult> {
    const prior =
      previousSummary !== undefined && previousSummary.trim().length > 0
        ? previousSummary.trim()
        : undefined;
    if (messages.length === 0) {
      return { summary: prior ?? "" };
    }

    // Put the previous summary into the text stream as well. If it is large,
    // it is split across requests just like messages instead of being clipped
    // before the model has seen it.
    const parts: string[] = [];
    if (prior !== undefined) parts.push(`${PREVIOUS_HEADER}${prior}`);
    for (const message of messages) parts.push(renderMessage(message));
    const transcript = parts.join("\n\n");

    if (transcript.trim().length === 0) {
      return { summary: "" };
    }

    let runningSummary: string | undefined;
    let remaining = transcript;
    while (remaining.length > 0) {
      const shownSummary =
        runningSummary === undefined
          ? undefined
          : clipText(
              runningSummary,
              this.#summaryBudgetTokens,
              this.#meter,
            );
      const prefix =
        shownSummary === undefined
          ? PROMPT_HEADER
          : `${PREVIOUS_HEADER}${shownSummary}\n\n${PROMPT_HEADER}`;
      const promptBudget = this.maxInputTokens - this.#systemTokens;
      if (this.#meter.measureText(prefix) >= promptBudget) {
        throw new ContextError(
          ERROR_MESSAGES.context.summarizerInputBudgetTooSmall(
            this.#systemTokens + this.#meter.measureText(prefix) + 1,
            this.maxInputTokens,
          ),
        );
      }

      const chunk = takeChunk(
        remaining,
        prefix,
        promptBudget,
        this.#meter,
      );
      const response = await this.#model.generate({
        messages: [
          { role: "system", content: this.#instructions },
          { role: "user", content: `${prefix}${chunk.text}` },
        ],
        tools: [],
        ...(signal === undefined ? {} : { signal }),
      });
      const summary = response.text?.trim() ?? "";
      if (summary.length === 0) {
        throw new ContextError(
          ERROR_MESSAGES.context.summarizerReturnedEmptySummary,
        );
      }
      runningSummary = summary;
      remaining = chunk.rest;
    }

    return { summary: runningSummary ?? "" };
  }
}
