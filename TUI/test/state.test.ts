import { describe, expect, test } from "bun:test";
import {
  AgentErrorStage,
  AgentEventType,
  AgentStatus,
} from "../../src/types/agent";
import type { AgentEvent, AgentResult } from "../../src/types/agent";
import { asSessionId, asToolCallId } from "../../src/types/ids";
import type { Message } from "../../src/types/message";
import type { SessionSummary } from "../../src/session/catalog";
import {
  chatReducer,
  createInitialChatState,
  describePhase,
  transcriptFromMessages,
} from "../src/chat/state";

const CALL_ID = asToolCallId("call-1");
const SESSION_SUMMARY: SessionSummary = {
  sessionId: asSessionId("saved-session"),
  createdAt: 1,
  updatedAt: 2,
  model: "test-model",
  cwd: "/work",
  messageCount: 2,
  lastPrompt: "hello",
};

function apply(
  state = createInitialChatState(),
  ...events: AgentEvent[]
): ReturnType<typeof chatReducer> {
  return events.reduce(
    (current, event) => chatReducer(current, { type: "agent-event", event }),
    state,
  );
}

function completed(output: string, steps = 1): AgentResult {
  return {
    status: AgentStatus.Completed,
    messages: [],
    output,
    steps,
    usage: { inputTokens: 1_200, outputTokens: 300 },
  };
}

describe("chatReducer", () => {
  test("maps a tool round trip and keeps exactly one final answer", () => {
    let state = chatReducer(createInitialChatState(), {
      type: "prompt",
      text: "inspect the agent",
    });

    state = apply(
      state,
      { type: AgentEventType.StepStart, step: 1 },
      {
        type: AgentEventType.ToolStart,
        step: 1,
        callId: CALL_ID,
        name: "read",
      },
      {
        type: AgentEventType.ToolResult,
        step: 1,
        result: {
          callId: CALL_ID,
          name: "read",
          content: "agent source",
          isError: false,
          durationMs: 42,
        },
      },
      {
        type: AgentEventType.ModelResponse,
        step: 1,
        response: { text: "Done.", toolCalls: [] },
      },
    );

    expect(state.phase).toBe("running");
    expect(state.activeTool).toBeUndefined();

    const tool = state.items.find((item) => item.kind === "tool");
    expect(tool).toMatchObject({
      kind: "tool",
      name: "read",
      status: "ok",
      durationMs: 42,
    });

    state = chatReducer(state, {
      type: "finished",
      result: completed("Done."),
    });

    expect(state.phase).toBe("ready");
    expect(state.items.filter((item) => item.kind === "assistant")).toHaveLength(
      1,
    );
    expect(state.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "success",
      text: "done · 1 step · 1.2k in · 300 out",
    });
  });

  test("sanitizes failed tool output and deduplicates the error notice", () => {
    let state = chatReducer(createInitialChatState(), {
      type: "prompt",
      text: "delete the build",
    });

    state = apply(
      state,
      {
        type: AgentEventType.ToolStart,
        step: 1,
        callId: CALL_ID,
        name: "bash",
      },
      {
        type: AgentEventType.ToolResult,
        step: 1,
        result: {
          callId: CALL_ID,
          name: "bash",
          content: "\u001b[31mdenied\u001b[0m\r\npath outside root",
          isError: true,
          durationMs: 8,
        },
      },
      {
        type: AgentEventType.Error,
        step: 1,
        stage: AgentErrorStage.Tools,
        error: new Error("permission denied"),
      },
    );

    const tool = state.items.find((item) => item.kind === "tool");
    expect(tool).toMatchObject({
      status: "error",
      detail: "denied path outside root",
    });

    state = chatReducer(state, {
      type: "finished",
      result: {
        status: AgentStatus.Error,
        stage: AgentErrorStage.Tools,
        error: new Error("permission denied"),
        messages: [],
        output: "permission denied",
        steps: 1,
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    });

    const errors = state.items.filter(
      (item) => item.kind === "notice" && item.tone === "danger",
    );
    expect(errors).toHaveLength(1);
    expect(state.phase).toBe("failed");
    expect(state.error).toBe("tools: permission denied");
  });

  test("keeps partial assistant text and marks an aborted turn", () => {
    let state = chatReducer(createInitialChatState(), {
      type: "prompt",
      text: "slow task",
    });
    state = apply(
      state,
      {
        type: AgentEventType.ModelResponse,
        step: 2,
        partial: true,
        response: { text: "partial answer", toolCalls: [] },
      },
      {
        type: AgentEventType.Stop,
        status: AgentStatus.Aborted,
        steps: 2,
      },
    );
    state = chatReducer(state, {
      type: "finished",
      result: {
        status: AgentStatus.Aborted,
        messages: [],
        output: "Run aborted.",
        steps: 2,
        usage: { inputTokens: 15, outputTokens: 7 },
      },
    });

    expect(state.phase).toBe("aborted");
    expect(state.items.find((item) => item.kind === "assistant")).toMatchObject({
      text: "partial answer",
      partial: true,
    });
    const last = state.items.at(-1);
    expect(last).toMatchObject({
      kind: "notice",
      tone: "warning",
    });
    expect(last?.kind === "notice" ? last.text : "").toContain(
      "partial history saved",
    );
  });

  test("leaves the running phase when an opening is cancelled", () => {
    const prompted = chatReducer(createInitialChatState(), {
      type: "prompt",
      text: "slow session open",
    });

    expect(prompted.phase).toBe("running");

    const cancelled = chatReducer(prompted, { type: "cancelled" });
    expect(cancelled.phase).toBe("aborted");
    expect(cancelled.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "warning",
      text: "cancelled before the turn started",
    });
  });

  test("reset returns a clean idle state", () => {
    const state = chatReducer(
      {
        ...createInitialChatState(),
        sessionId: "session-1",
        phase: "ready",
      },
      { type: "reset" },
    );

    expect(state).toEqual(createInitialChatState());
  });
});

describe("session history", () => {
  test("hydrates user, assistant, and paired tool rows", () => {
    const callId = asToolCallId("call-1");
    const messages: Message[] = [
      { role: "user", content: "inspect" },
      {
        role: "assistant",
        content: "checking",
        toolCalls: [
          { id: callId, name: "read", arguments: { path: "a.ts" } },
        ],
      },
      { role: "tool", toolCallId: callId, content: "file body" },
      { role: "assistant", content: "done" },
    ];

    const history = transcriptFromMessages(messages);
    expect(history.items.map((item) => item.kind)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(history.items[2]).toMatchObject({
      kind: "tool",
      callId,
      name: "read",
      status: "ok",
      detail: "file body",
    });
    expect(history.nextId).toBe(5);
  });

  test("marks missing tool results and keeps orphan results visible", () => {
    const missing = asToolCallId("missing");
    const orphan = asToolCallId("orphan");
    const history = transcriptFromMessages([
      {
        role: "assistant",
        toolCalls: [{ id: missing, name: "read", arguments: {} }],
      },
      { role: "tool", toolCallId: orphan, content: "orphan output" },
    ]);

    expect(history.items).toMatchObject([
      {
        kind: "tool",
        callId: missing,
        status: "error",
        detail: "no recorded result",
      },
      {
        kind: "tool",
        callId: orphan,
        name: "tool",
        status: "ok",
        detail: "orphan output",
      },
    ]);
  });

  test("a resumed action replaces the transcript and reports the session", () => {
    const state = chatReducer(
      {
        ...createInitialChatState(),
        phase: "failed",
        error: "boom",
      },
      {
        type: "resumed",
        sessionId: "saved-session",
        messages: [
          { role: "user", content: "hello" },
          { role: "assistant", content: "hi" },
        ],
      },
    );

    expect(state.sessionId).toBe("saved-session");
    expect(state.phase).toBe("ready");
    expect(state.error).toBeUndefined();
    expect(state.items.slice(0, 2)).toMatchObject([
      { kind: "user", text: "hello" },
      { kind: "assistant", text: "hi", partial: false },
    ]);
    expect(state.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "success",
      text: "resumed session saved-session · 2 messages",
    });
  });

  test("resume-started leaves the previous failure behind", () => {
    const state = chatReducer(
      {
        ...createInitialChatState(),
        phase: "failed",
        error: "boom",
      },
      { type: "resume-started" },
    );

    expect(state.phase).toBe("running");
    expect(state.error).toBeUndefined();
  });

  test("sessions-listed opens the picker and arrow selection wraps", () => {
    const sessions: SessionSummary[] = [
      {
        sessionId: asSessionId("newer"),
        createdAt: 1,
        updatedAt: 2,
        model: "test-model",
        cwd: "/work",
        messageCount: 3,
        lastPrompt: "fix the parser",
      },
      {
        sessionId: asSessionId("older"),
        createdAt: 1,
        updatedAt: 1,
        model: "test-model",
        cwd: "/work",
        messageCount: 1,
      },
    ];

    const opened = chatReducer(createInitialChatState(), {
      type: "sessions-listed",
      sessions,
    });
    expect(opened.phase).toBe("ready");
    expect(opened.resumePicker).toEqual({ sessions, selected: 0 });

    const down = chatReducer(opened, { type: "resume-selection", delta: 1 });
    expect(down.resumePicker?.selected).toBe(1);

    const wrapped = chatReducer(down, {
      type: "resume-selection",
      delta: 1,
    });
    expect(wrapped.resumePicker?.selected).toBe(0);

    const up = chatReducer(wrapped, { type: "resume-selection", delta: -1 });
    expect(up.resumePicker?.selected).toBe(1);

    const closed = chatReducer(up, { type: "resume-picker-closed" });
    expect(closed.resumePicker).toBeUndefined();
  });

  test("an empty session list still opens the picker", () => {
    const state = chatReducer(createInitialChatState(), {
      type: "sessions-listed",
      sessions: [],
    });

    expect(state.resumePicker).toEqual({ sessions: [], selected: 0 });
    expect(
      chatReducer(state, { type: "resume-selection", delta: 1 }),
    ).toBe(state);
  });

  test("resume-started closes the picker", () => {
    const opened = chatReducer(createInitialChatState(), {
      type: "sessions-listed",
      sessions: [SESSION_SUMMARY],
    });

    const state = chatReducer(opened, { type: "resume-started" });
    expect(state.phase).toBe("running");
    expect(state.resumePicker).toBeUndefined();
  });
});

describe("describePhase", () => {
  test("reports the active tool while running", () => {
    const state = {
      ...createInitialChatState(),
      phase: "running" as const,
      step: 3,
      activeTool: "grep",
    };
    expect(describePhase(state)).toEqual({
      label: "tool grep",
      tone: "warning",
    });
  });

  test("reports waiting after a step without a tool", () => {
    const state = {
      ...createInitialChatState(),
      phase: "running" as const,
      step: 2,
    };
    expect(describePhase(state)).toEqual({
      label: "step 2 · waiting",
      tone: "accent",
    });
  });
});
