import { describe, expect, test } from "bun:test";
import { validateConversation } from "../src/agent/conversation";
import { CompactingContext } from "../src/context/compacting";
import { ModelSummarizer } from "../src/context/model-summarizer";
import { CharTokenMeter } from "../src/context/token-meter";
import { CompactionTrigger } from "../src/types/context";
import type {
  SummarizeInput,
  SummarizeResult,
  Summarizer,
} from "../src/types/context";
import { asToolCallId } from "../src/types/ids";
import type { Message } from "../src/types/message";
import type {
  Model,
  ModelRequest,
  ModelResponse,
} from "../src/types/model";

class RecordingSummarizer implements Summarizer {
  readonly calls: SummarizeInput[] = [];

  constructor(private readonly summary = "condensed history") {}

  async summarize(input: SummarizeInput): Promise<SummarizeResult> {
    this.calls.push(input);
    return { summary: this.summary };
  }
}

function history(turns: number): Message[] {
  const messages: Message[] = [];
  for (let index = 0; index < turns; index += 1) {
    messages.push({
      role: "user",
      content: `question ${index} ${"x".repeat(120)}`,
    });
    messages.push({
      role: "assistant",
      content: `answer ${index} ${"y".repeat(120)}`,
    });
  }
  return messages;
}

describe("CompactingContext", () => {
  test("leaves history untouched below the compaction threshold", async () => {
    const summarizer = new RecordingSummarizer();
    const context = new CompactingContext({
      budget: { contextWindow: 10_000 },
      summarizer,
    });
    const messages = history(2);

    const prepared = await context.prepare({ messages });

    expect(prepared.compacted).toBe(false);
    expect(prepared.messages).toEqual(messages);
    expect(summarizer.calls).toHaveLength(0);
  });

  test("summarizes old turns and keeps recent history under the window", async () => {
    const summarizer = new RecordingSummarizer("older work is summarized");
    const context = new CompactingContext({
      budget: {
        contextWindow: 1_000,
        reserveTokens: 100,
        keepRecentTokens: 260,
        compactThreshold: 0.5,
      },
      summarizer,
    });
    const messages = history(12);
    const meter = new CharTokenMeter();

    const prepared = await context.prepare({ messages });

    expect(prepared.compacted).toBe(true);
    expect(prepared.messages[0]).toEqual({
      role: "user",
      content: expect.stringContaining("older work is summarized"),
    });
    expect(prepared.messages.at(-1)).toEqual(messages.at(-1)!);
    expect(prepared.tokensEstimated).toBeLessThanOrEqual(900);
    expect(meter.estimate(prepared.messages)).toBe(prepared.tokensEstimated);
    expect(() => validateConversation(prepared.messages)).not.toThrow();
    expect(summarizer.calls.length).toBeGreaterThan(0);
  });

  test("does not leave an orphaned tool result at the retention boundary", async () => {
    const summarizer = new RecordingSummarizer();
    const context = new CompactingContext({
      budget: {
        contextWindow: 900,
        reserveTokens: 50,
        keepRecentTokens: 90,
        compactThreshold: 0.2,
      },
      summarizer,
    });
    const messages: Message[] = [
      { role: "user", content: `start ${"a".repeat(100)}` },
      { role: "assistant", content: `plan ${"b".repeat(100)}` },
      { role: "user", content: `inspect ${"c".repeat(100)}` },
      {
        role: "assistant",
        toolCalls: [
          {
            id: asToolCallId("call-1"),
            name: "read",
            arguments: { path: "src/a.ts" },
          },
        ],
      },
      {
        role: "tool",
        toolCallId: asToolCallId("call-1"),
        content: `file ${"d".repeat(200)}`,
      },
      {
        role: "assistant",
        content: `analysis ${"e".repeat(100)}`,
      },
      { role: "user", content: `follow up ${"f".repeat(100)}` },
      { role: "assistant", content: `final ${"g".repeat(100)}` },
    ];

    const prepared = await context.prepare({ messages });

    expect(prepared.compacted).toBe(true);
    expect(() => validateConversation(prepared.messages)).not.toThrow();
  });

  test("folds oversized dropped prefixes into a running summary", async () => {
    const summarizer = new RecordingSummarizer();
    const context = new CompactingContext({
      budget: {
        contextWindow: 700,
        reserveTokens: 50,
        keepRecentTokens: 120,
        compactThreshold: 0.4,
      },
      summarizer,
      summaryInputTokens: 40,
    });
    const messages = history(10);

    const prepared = await context.prepare({ messages });

    expect(prepared.compacted).toBe(true);
    expect(summarizer.calls.length).toBeGreaterThan(1);
    expect(summarizer.calls[0]?.previousSummary).toBeUndefined();
    expect(summarizer.calls[1]?.previousSummary).toBe("condensed history");
  });

  test("supports explicit compaction with the requested trigger", async () => {
    const context = new CompactingContext({
      budget: { contextWindow: 1_000, compactThreshold: 0.5 },
      summarizer: new RecordingSummarizer("manual summary"),
    });

    const result = await context.compact({
      messages: history(8),
      trigger: CompactionTrigger.Manual,
    });

    expect(result.trigger).toBe(CompactionTrigger.Manual);
    expect(result.summary).toBe("manual summary");
    expect(result.tokensBefore).toBeGreaterThan(result.tokensAfter);
    expect(() => validateConversation(result.messages)).not.toThrow();
  });

  test("reports summarizer failures as context errors", async () => {
    const context = new CompactingContext({
      budget: { contextWindow: 500, compactThreshold: 0.2 },
      summarizer: {
        async summarize() {
          throw new Error("provider unavailable");
        },
      },
    });

    await expect(
      context.prepare({ messages: history(8) }),
    ).rejects.toThrow(/summarization failed: provider unavailable/i);
  });

  test("rejects invalid budgets at construction time", () => {
    expect(
      () =>
        new CompactingContext({
          budget: { contextWindow: 0 },
          summarizer: new RecordingSummarizer(),
        }),
    ).toThrow(/contextWindow/);
    expect(
      () =>
        new CompactingContext({
          budget: { contextWindow: 100, reserveTokens: 100 },
          summarizer: new RecordingSummarizer(),
        }),
    ).toThrow(/room/i);
  });
});

describe("ModelSummarizer", () => {
  test("sends a bounded transcript and carries the previous summary", async () => {
    const requests: ModelRequest[] = [];
    const model: Model = {
      async generate(input): Promise<ModelResponse> {
        requests.push(input);
        return { text: "  merged summary  ", toolCalls: [] };
      },
    };
    const summarizer = new ModelSummarizer({
      model,
      maxInputTokens: 200,
    });

    const result = await summarizer.summarize({
      messages: [
        { role: "user", content: `old ${"x".repeat(4_000)}` },
        { role: "assistant", content: "answer" },
      ],
      previousSummary: "earlier decisions",
    });

    expect(result.summary).toBe("merged summary");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools).toEqual([]);
    expect(requests[0]?.messages[0]?.role).toBe("system");
    const prompt = requests[0]?.messages[1];
    expect(prompt?.role).toBe("user");
    if (prompt?.role === "user") {
      expect(prompt.content).toContain("Previous summary:");
      expect(prompt.content).toContain("earlier decisions");
      expect(prompt.content.length).toBeLessThanOrEqual(800);
    }
  });
});
