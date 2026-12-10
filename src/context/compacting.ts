import {
  ConfigurationError,
  ContextError,
  ERROR_MESSAGES,
  toError,
} from "../errors";
import {
  CompactionTrigger,
  type CompactInput,
  type CompactionResult,
  type ContextBudget,
  type ContextManager,
  type PrepareContextInput,
  type PreparedContext,
  type Summarizer,
  type TokenMeter,
  type TokenUsage,
} from "../types/context";
import type { Message } from "../types/message";
import { omitUndefined } from "../util/omit-undefined";
import {
  CharTokenMeter,
  estimateMessageTokens,
} from "./token-meter";

export interface CompactingContextOptions {
  readonly budget: ContextBudget;
  readonly summarizer: Summarizer;
  /** Injectable meter for deterministic tests. Defaults to CharTokenMeter. */
  readonly meter?: TokenMeter;
  /**
   * Largest history chunk sent to one summarizer call. Defaults to the
   * summarizer's declared input limit or a quarter of the input budget,
   * whichever is smaller. Older chunks are folded into the running summary.
   */
  readonly summaryInputTokens?: number;
}

interface NormalizedBudget {
  readonly availableInputTokens: number;
  readonly thresholdTokens: number;
  readonly keepRecentTokens: number;
  readonly summaryInputTokens: number;
}

function requirePositiveInteger(value: number, message: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new ConfigurationError(message);
  }
  return value;
}

function requireNonNegativeInteger(
  value: number | undefined,
  fallback: number,
  message: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 0) {
    throw new ConfigurationError(message);
  }
  return resolved;
}

function normalizeBudget(
  budget: ContextBudget,
  summaryInputTokens: number | undefined,
  declaredSummaryInputTokens: number | undefined,
): NormalizedBudget {
  if (!budget || typeof budget !== "object") {
    throw new ConfigurationError(ERROR_MESSAGES.context.budgetDoesNotFit);
  }
  const contextWindow = requirePositiveInteger(
    budget.contextWindow,
    ERROR_MESSAGES.context.contextWindowMustBePositiveInteger,
  );
  const reserveTokens = requireNonNegativeInteger(
    budget.reserveTokens,
    Math.floor(contextWindow * 0.1),
    ERROR_MESSAGES.context.reserveTokensMustBeNonNegativeInteger,
  );
  const availableInputTokens = contextWindow - reserveTokens;
  if (availableInputTokens <= 0) {
    throw new ConfigurationError(ERROR_MESSAGES.context.budgetDoesNotFit);
  }

  const compactThreshold = budget.compactThreshold ?? 0.9;
  if (
    !Number.isFinite(compactThreshold) ||
    compactThreshold <= 0 ||
    compactThreshold > 1
  ) {
    throw new ConfigurationError(
      ERROR_MESSAGES.context.compactThresholdMustBeFraction,
    );
  }
  const requestedThreshold = Math.floor(contextWindow * compactThreshold);
  // A large reserve can push the requested threshold past the real input
  // budget. Compacting only after that point would return history that already
  // eats the space reserved for the next answer.
  const thresholdTokens = Math.min(
    requestedThreshold,
    availableInputTokens,
  );
  if (thresholdTokens <= 0) {
    throw new ConfigurationError(ERROR_MESSAGES.context.budgetDoesNotFit);
  }

  const keepRecentTokens = Math.min(
    requireNonNegativeInteger(
      budget.keepRecentTokens,
      Math.floor(availableInputTokens * 0.4),
      ERROR_MESSAGES.context.keepRecentTokensMustBeNonNegativeInteger,
    ),
    thresholdTokens,
  );

  const defaultSummaryBudget = Math.max(
    1,
    Math.floor(availableInputTokens * 0.25),
  );
  const summaryBudget =
    summaryInputTokens === undefined
      ? Math.min(
          defaultSummaryBudget,
          isPositiveInteger(declaredSummaryInputTokens)
            ? declaredSummaryInputTokens
            : defaultSummaryBudget,
        )
      : requirePositiveInteger(
          summaryInputTokens,
          ERROR_MESSAGES.context.summaryInputTokensMustBePositiveInteger,
        );

  return {
    availableInputTokens,
    thresholdTokens,
    keepRecentTokens,
    summaryInputTokens: Math.min(summaryBudget, availableInputTokens),
  };
}

function isPositiveInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isInteger(value) && value > 0;
}

/**
 * Keep a conversation inside a model's context window without silently
 * discarding old turns.
 *
 * Once history crosses the configured threshold, the oldest turns are folded
 * into a running summary and the most recent turns stay verbatim. An explicit
 * `compact()` is available for a user-triggered `/compact` action.
 *
 * The manager deliberately leaves provider calls to the `Summarizer` contract,
 * so the core loop and context policy stay independent.
 */
export class CompactingContext implements ContextManager {
  readonly #meter: TokenMeter;
  readonly #summarizer: Summarizer;
  readonly #budget: NormalizedBudget;

  constructor(options: CompactingContextOptions) {
    if (
      !options.summarizer ||
      typeof options.summarizer.summarize !== "function"
    ) {
      throw new ConfigurationError(
        ERROR_MESSAGES.context.summarizerMustProvideSummarize,
      );
    }
    this.#meter = options.meter ?? new CharTokenMeter();
    this.#summarizer = options.summarizer;
    this.#budget = normalizeBudget(
      options.budget,
      options.summaryInputTokens,
      options.summarizer.maxInputTokens,
    );
  }

  async prepare({
    messages,
    system,
    signal,
  }: PrepareContextInput): Promise<PreparedContext> {
    const tokensEstimated = this.#meter.estimate(messages);
    const systemTokens =
      system === undefined ? 0 : this.#meter.measureText(system);
    if (tokensEstimated + systemTokens <= this.#budget.thresholdTokens) {
      return {
        messages: [...messages],
        ...(system === undefined ? {} : { system }),
        compacted: false,
        tokensEstimated,
      };
    }

    const result = await this.#compact(
      messages,
      CompactionTrigger.Threshold,
      signal,
      systemTokens,
    );
    return {
      messages: result.messages,
      ...(system === undefined ? {} : { system }),
      compacted: true,
      tokensEstimated: result.tokensAfter,
    };
  }

  async compact(input: CompactInput): Promise<CompactionResult> {
    return this.#compact(
      input.messages,
      input.trigger,
      input.signal,
      0,
    );
  }

  observe(usage: TokenUsage): void {
    this.#meter.record(usage);
  }

  async #compact(
    messages: readonly Message[],
    trigger: CompactionTrigger,
    signal: AbortSignal | undefined,
    systemTokens: number,
  ): Promise<CompactionResult> {
    const tokensBefore = this.#meter.estimate(messages);
    const availableForMessages =
      this.#budget.availableInputTokens - systemTokens;
    if (availableForMessages <= 0) {
      throw new ContextError(ERROR_MESSAGES.context.budgetDoesNotFit);
    }

    let kept = this.#trimStart(messages, this.#budget.keepRecentTokens);
    let dropped = messages.slice(0, messages.length - kept.length);
    if (dropped.length === 0) {
      // The threshold is below the keep budget only for unusual budgets. Fold
      // the whole conversation rather than returning an over-budget rewrite.
      dropped = [...messages];
      kept = [];
    }

    let summary =
      dropped.length === 0
        ? ""
        : await this.#summarizeChunks(dropped, undefined, signal);
    let summaryTokens = this.#meter.measureText(summary);
    if (summaryTokens > availableForMessages) {
      throw new ContextError(
        ERROR_MESSAGES.context.summaryExceedsBudget(
          availableForMessages,
          summaryTokens,
        ),
      );
    }

    // A summary can be larger than expected. If it leaves too little room for
    // the retained turns, fold the dropped part of those turns into the same
    // summary instead of silently discarding them.
    let allowedKeptTokens = availableForMessages - summaryTokens;
    let fitted = this.#trimStart(kept, allowedKeptTokens);
    while (fitted.length < kept.length) {
      const extra = kept.slice(0, kept.length - fitted.length);
      summary = await this.#summarizeChunks(extra, summary, signal);
      summaryTokens = this.#meter.measureText(summary);
      if (summaryTokens > availableForMessages) {
        throw new ContextError(
          ERROR_MESSAGES.context.summaryExceedsBudget(
            availableForMessages,
            summaryTokens,
          ),
        );
      }
      allowedKeptTokens = availableForMessages - summaryTokens;
      kept = fitted;
      fitted = this.#trimStart(kept, allowedKeptTokens);
    }

    const compacted =
      summary.length === 0 ? [...messages] : withSummary(summary, fitted);
    const tokensAfter = this.#meter.estimate(compacted);
    if (tokensAfter > availableForMessages) {
      throw new ContextError(
        ERROR_MESSAGES.context.summaryExceedsBudget(
          availableForMessages,
          tokensAfter,
        ),
      );
    }

    return {
      messages: compacted,
      summary,
      tokensBefore,
      tokensAfter,
      trigger,
      details: {
        droppedMessages: messages.length - fitted.length,
        keptMessages: fitted.length,
      },
    };
  }

  async #summarizeChunks(
    messages: readonly Message[],
    previousSummary: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    let summary = previousSummary;
    for (const chunk of splitForSummary(
      messages,
      this.#budget.summaryInputTokens,
    )) {
      try {
        const result = await this.#summarizer.summarize(
          omitUndefined({
            messages: [...chunk],
            previousSummary: summary,
            signal,
          }),
        );
        if (
          !result ||
          typeof result.summary !== "string" ||
          result.summary.trim().length === 0
        ) {
          throw new ContextError(
            ERROR_MESSAGES.context.summarizerReturnedEmptySummary,
          );
        }
        summary = result.summary.trim();
      } catch (error) {
        if (error instanceof ContextError) throw error;
        const failure = toError(error);
        throw new ContextError(
          ERROR_MESSAGES.context.summarizationFailed(failure.message),
          { cause: failure },
        );
      }
    }
    return summary ?? "";
  }

  /** Keep the longest safe suffix that fits the token budget. */
  #trimStart(messages: readonly Message[], maxTokens: number): Message[] {
    if (maxTokens <= 0 || messages.length === 0) return [];

    let start = messages.length;
    let tokens = 0;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message === undefined) continue;
      const nextTokens = estimateMessageTokens(message);
      if (start < messages.length && tokens + nextTokens > maxTokens) break;
      start = index;
      tokens += nextTokens;
    }

    start = safeStart(messages, start);
    if (start >= messages.length) return [];
    const kept = messages.slice(start);
    return this.#meter.estimate(kept) <= maxTokens ? kept : [];
  }
}

/**
 * Never start a retained suffix on a tool result: its assistant call would be
 * in the dropped prefix. Starting on an assistant call is valid because its
 * results follow it.
 */
function safeStart(messages: readonly Message[], start: number): number {
  let index = Math.max(0, Math.min(start, messages.length));
  while (index < messages.length && messages[index]?.role === "tool") {
    index += 1;
  }
  return index;
}

function withSummary(summary: string, kept: readonly Message[]): Message[] {
  const first = kept[0];
  if (first?.role === "user") {
    return [
      { role: "user", content: `${summary}\n\n${first.content}` },
      ...kept.slice(1),
    ];
  }
  return [{ role: "user", content: summary }, ...kept];
}

/** Split old history so each summarizer call stays inside its own budget. */
function splitForSummary(
  messages: readonly Message[],
  maxTokens: number,
): Message[][] {
  const chunks: Message[][] = [];
  let start = 0;
  while (start < messages.length) {
    let end = start + 1;
    let tokens = estimateMessageTokens(messages[start]!);
    while (end < messages.length) {
      const next = estimateMessageTokens(messages[end]!);
      if (tokens + next > maxTokens) break;
      tokens += next;
      end += 1;
    }

    if (end < messages.length) {
      // Prefer a user-turn boundary so a chunk does not end mid tool pair.
      for (let candidate = end; candidate > start + 1; candidate -= 1) {
        if (messages[candidate]?.role === "user") {
          end = candidate;
          break;
        }
      }
    }

    chunks.push(messages.slice(start, end));
    start = end;
  }
  return chunks;
}
